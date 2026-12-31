package api

import (
	"errors"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	"net/http"
	"regexp"
	"strings"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"golang.org/x/crypto/bcrypt"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
)

var reValidUsername = regexp.MustCompile(`^[a-zA-Z0-9_.-]{2,32}$`)

type sessionUserResponse struct {
	MijiaAvailable *bool                  `json:"mijiaAvailable,omitempty"`
	Panel          bool                   `json:"panel,omitempty"`
	Id             openapi_types.UUID     `json:"id"`
	Username       string                 `json:"username"`
	DisplayName    string                 `json:"displayName"`
	Role           gen.SessionUserRole    `json:"role"`
	HouseholdId    *string                `json:"householdId,omitempty"`
	HouseholdName  string                 `json:"householdName,omitempty"`
	InviteToken    string                 `json:"inviteToken,omitempty"`
	AccessRevision string                 `json:"accessRevision"`
	Policy         itemstore.AccessPolicy `json:"policy"`
	TimeZone       string                 `json:"timeZone"`
}

func (s *Server) sessionUserPayload(a Account) sessionUserResponse {
	resp := sessionUserResponse{
		Id:            a.ID,
		Username:      a.Username,
		DisplayName:   a.DisplayName,
		Role:          gen.SessionUserRole(a.Role),
		HouseholdName: a.HouseholdName, AccessRevision: a.AccessRevision, Policy: a.Policy, TimeZone: a.TimeZone,
	}
	if a.HouseholdID != nil && *a.HouseholdID != uuid.Nil {
		s := a.HouseholdID.String()
		resp.HouseholdId = &s
	}
	if a.Panel {
		// A shared terminal needs a signed-in scope, never the real family identifier or device grant list.
		scope := "panel"
		resp.Panel = true
		resp.HouseholdId = &scope
		resp.HouseholdName = ""
		resp.Username = "panel"
		resp.Policy.Grants = []itemstore.Grant{}
		return resp
	}
	if a.Role == "admin" && a.InviteToken != "" {
		resp.InviteToken = a.InviteToken
	}
	if a.Role == "admin" && !a.Policy.Restricted {
		available := s.mijiaQR != nil && (s.options.Demo || s.options.AllowCloudDevices)
		resp.MijiaAvailable = &available
	}
	return resp
}

type registerRequest struct {
	Username      string `json:"username"`
	DisplayName   string `json:"displayName,omitempty"`
	Password      string `json:"password"`
	Role          string `json:"role"`
	HouseholdName string `json:"householdName,omitempty"`
	GroupCode     string `json:"groupCode,omitempty"`
}

// Register 创建管理员账号（自动新建家庭组并生成绑定码）或普通成员账号（初始未绑定家庭）。
func (s *Server) Register(w http.ResponseWriter, r *http.Request) {
	hs, ok := s.accounts.(HouseholdStore)
	if !ok {
		writeError(w, http.StatusServiceUnavailable, gen.INTERNAL, "当前服务未启用账号注册")
		return
	}
	var req registerRequest
	if !decodeJSONBody(w, r, &req) {
		return
	}
	username := strings.TrimSpace(req.Username)
	if !reValidUsername.MatchString(username) {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "用户名需为 2–32 位字母、数字、下划线或短横线")
		return
	}
	if len(req.Password) < 6 || len(req.Password) > 72 {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "口令长度需在 6–72 位之间")
		return
	}
	role := strings.TrimSpace(req.Role)
	if role != "admin" && role != "member" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "角色必须是 admin（管理员）或 member（普通成员）")
		return
	}
	if !s.allowRegistration(w, role, req.GroupCode, req.Password, req.HouseholdName) {
		return
	}
	displayName := strings.TrimSpace(req.DisplayName)
	if displayName == "" {
		displayName = username
	}
	if len([]rune(displayName)) > 32 {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "显示名称不能超过 32 个字符")
		return
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(req.Password), bcrypt.DefaultCost)
	if err != nil {
		s.log.ErrorContext(r.Context(), "生成口令哈希失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "注册失败")
		return
	}

	acct, err := hs.RegisterUser(r.Context(), username, displayName, string(hash), role, req.HouseholdName)
	if err != nil {
		if errors.Is(err, ErrHouseholdLimit) {
			writeError(w, 409, gen.CONFLICT, ErrHouseholdLimit.Error())
			return
		}
		if errors.Is(err, ErrUsernameExists) {
			writeError(w, http.StatusConflict, gen.CONFLICT, "该用户名已被注册")
			return
		}
		s.log.ErrorContext(r.Context(), "注册账号失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "注册失败")
		return
	}

	if !s.issueSession(w, r, acct) {
		return
	}
	writeJSON(w, http.StatusCreated, s.sessionUserPayload(acct))
}

type bindHouseholdRequest struct {
	InviteToken string `json:"inviteToken"`
}

// BindHousehold 普通成员输入管理员提供的家庭绑定码加入对应家庭组。
func (s *Server) BindHousehold(w http.ResponseWriter, r *http.Request) {
	hs, ok := s.accounts.(HouseholdStore)
	if !ok {
		writeError(w, http.StatusServiceUnavailable, gen.INTERNAL, "当前服务未启用家庭绑定")
		return
	}
	acct, ok := AccountFrom(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, gen.UNAUTHENTICATED, "未登录")
		return
	}
	if acct.HouseholdID != nil || acct.Role == "admin" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "已属于一个家庭，请先退出原家庭")
		return
	}
	var req bindHouseholdRequest
	if !decodeJSONBody(w, r, &req) {
		return
	}
	if !s.options.Demo && strings.EqualFold(strings.TrimSpace(req.InviteToken), "HOME-DEMO-2026") {
		writeError(w, 400, gen.VALIDATIONFAILED, ErrInvalidInviteToken.Error())
		return
	}
	updated, err := hs.BindMemberToHousehold(r.Context(), uuid.UUID(acct.ID), req.InviteToken)
	if err != nil {
		if errors.Is(err, ErrInvalidInviteToken) {
			writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, err.Error())
			return
		}
		s.log.ErrorContext(r.Context(), "绑定家庭失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "绑定家庭失败")
		return
	}
	writeJSON(w, http.StatusOK, s.sessionUserPayload(updated))
}

// RotateHouseholdInviteToken 管理员重新生成本家庭的绑定邀请码。
func (s *Server) RotateHouseholdInviteToken(w http.ResponseWriter, r *http.Request) {
	if !requireAdmin(w, r) {
		return
	}
	hs, ok := s.accounts.(HouseholdStore)
	if !ok {
		writeError(w, http.StatusServiceUnavailable, gen.INTERNAL, "当前服务未启用家庭管理")
		return
	}
	acct, _ := AccountFrom(r.Context())
	if acct.HouseholdID == nil {
		writeError(w, http.StatusForbidden, gen.FORBIDDEN, "未绑定家庭")
		return
	}
	token, err := hs.RotateInviteToken(r.Context(), *acct.HouseholdID)
	if err != nil {
		s.log.ErrorContext(r.Context(), "刷新家庭绑定码失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "刷新绑定码失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"inviteToken": token})
}

// ListHouseholdMembers 列出当前家庭组内成员列表。
func (s *Server) ListHouseholdMembers(w http.ResponseWriter, r *http.Request) {
	hs, ok := s.accounts.(HouseholdStore)
	if !ok {
		writeJSON(w, http.StatusOK, []HouseholdMember{})
		return
	}
	acct, ok := AccountFrom(r.Context())
	if !ok || acct.HouseholdID == nil {
		writeError(w, http.StatusForbidden, gen.FORBIDDEN, "请先绑定家庭")
		return
	}
	members, err := hs.ListHouseholdMembers(r.Context(), *acct.HouseholdID)
	if err != nil {
		s.log.ErrorContext(r.Context(), "查询家庭成员失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "查询家庭成员失败")
		return
	}
	if acct.Role != "admin" {
		for i := range members {
			members[i].Policy = itemstore.AccessPolicy{}
			members[i].Username = ""
		}
	}
	writeJSON(w, http.StatusOK, members)
}
