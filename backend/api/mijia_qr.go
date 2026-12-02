package api

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

type createMijiaQRInput struct {
	Region string `json:"region"`
}

type bindMijiaInput struct {
	SessionID string `json:"sessionId"`
	DeviceID  string `json:"deviceId"`
	IP        string `json:"ip,omitempty"`
}

type bindMijiaResponse struct {
	Binding map[string]string `json:"binding"`
	Probe   probeResponse     `json:"probe"`
}

// CreateMijiaQRSession 发起米家二维码扫码登录会话（仅管理员，会话仅存内存）。
func (s *Server) CreateMijiaQRSession(w http.ResponseWriter, r *http.Request) {
	if !requireAdmin(w, r) {
		return
	}
	if s.mijiaQR == nil {
		writeError(w, http.StatusServiceUnavailable, gen.INTERNAL, "当前服务未启用米家扫码绑定")
		return
	}
	var body createMijiaQRInput
	if r.Body != nil {
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&body); err != nil && !errors.Is(err, io.EOF) {
			writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, decodeErrorMessage(err))
			return
		}
	}
	acct, _ := AccountFrom(r.Context())
	snap, err := s.mijiaQR.CreateSession(r.Context(), acct.ID.String(), body.Region)
	if err != nil {
		if errors.Is(err, mijialan.ErrQRInvalidRegion) {
			writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, err.Error())
			return
		}
		s.log.ErrorContext(r.Context(), "创建米家扫码会话失败", "err", err)
		writeError(w, http.StatusServiceUnavailable, gen.INTERNAL, "获取米家登录二维码失败，请稍后重试")
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

// GetMijiaQRSession 轮询米家扫码会话状态与脱敏设备列表（仅发起该会话的管理员可访问）。
func (s *Server) GetMijiaQRSession(w http.ResponseWriter, r *http.Request, sessionId string) {
	if !requireAdmin(w, r) {
		return
	}
	if s.mijiaQR == nil {
		writeError(w, http.StatusServiceUnavailable, gen.INTERNAL, "当前服务未启用米家扫码绑定")
		return
	}
	acct, _ := AccountFrom(r.Context())
	snap, err := s.mijiaQR.GetSession(sessionId, acct.ID.String())
	if err != nil {
		switch {
		case errors.Is(err, mijialan.ErrQRSessionNotFound):
			writeError(w, http.StatusNotFound, gen.NOTFOUND, err.Error())
		case errors.Is(err, mijialan.ErrQRSessionForbidden):
			writeError(w, http.StatusForbidden, gen.FORBIDDEN, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, gen.INTERNAL, "查询扫码状态失败")
		}
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

// BindMijiaItem 消费扫码选中的单台米家设备：落盘单设备 token、保存非敏感 binding、销毁内存会话并自动探测。
func (s *Server) BindMijiaItem(w http.ResponseWriter, r *http.Request, id openapi_types.UUID) {
	if !requireAdmin(w, r) {
		return
	}
	if s.mijiaQR == nil || s.mijiaTokens == nil {
		writeError(w, http.StatusServiceUnavailable, gen.INTERNAL, "当前服务未启用米家扫码绑定")
		return
	}
	var body bindMijiaInput
	if !decodeJSONBody(w, r, &body) {
		return
	}
	body.SessionID = strings.TrimSpace(body.SessionID)
	body.DeviceID = strings.TrimSpace(body.DeviceID)
	body.IP = strings.TrimSpace(body.IP)
	if body.SessionID == "" || body.DeviceID == "" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "sessionId 与 deviceId 不能为空")
		return
	}

	driver, _, ok := s.resolveNetworkDevice(w, r, id, nil, "米家扫码绑定", "该类型不需要米家绑定")
	if !ok {
		return
	}
	if driver != mijialan.DriverName {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "该设备不是米家局域网驱动类型")
		return
	}

	acct, _ := AccountFrom(r.Context())
	chosen, err := s.mijiaQR.ConsumeDevice(body.SessionID, acct.ID.String(), body.DeviceID)
	if err != nil {
		switch {
		case errors.Is(err, mijialan.ErrQRSessionNotFound):
			writeError(w, http.StatusNotFound, gen.NOTFOUND, err.Error())
		case errors.Is(err, mijialan.ErrQRSessionForbidden):
			writeError(w, http.StatusForbidden, gen.FORBIDDEN, err.Error())
		case errors.Is(err, mijialan.ErrQRSessionNotReady), errors.Is(err, mijialan.ErrQRDeviceNotFound):
			writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取扫码设备失败")
		}
		return
	}

	ip := chosen.IP
	if body.IP != "" {
		ip = body.IP
	}
	if chosen.Model == "" || chosen.DeviceID == "" || ip == "" || chosen.Token == "" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "所选设备缺少型号、局域网 IP 或 token，无法绑定")
		return
	}

	// 只合并写入选中设备的 token 到本地未入库凭据文件（0600 权限），不记日志。
	if err := s.mijiaTokens.SetToken(chosen.DeviceID, chosen.Token); err != nil {
		s.log.ErrorContext(r.Context(), "写入本地米家凭据文件失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "保存本地设备凭据失败")
		return
	}

	// 合并非敏感 binding 到 item.attrs（绝不写入 token）。
	existing, err := s.items.GetItem(r.Context(), uuid.UUID(id))
	if err != nil {
		writeError(w, http.StatusNotFound, gen.NOTFOUND, "物品不存在")
		return
	}
	attrsMap := make(map[string]any)
	if len(existing.Attrs) > 0 {
		_ = json.Unmarshal(existing.Attrs, &attrsMap)
	}
	binding := map[string]string{
		"model":    chosen.Model,
		"deviceId": chosen.DeviceID,
		"ip":       ip,
	}
	attrsMap[control.BindingAttrsKey] = binding
	attrsJSON, err := json.Marshal(attrsMap)
	if err != nil {
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "序列化绑定属性失败")
		return
	}
	if _, err := s.items.UpdateItem(r.Context(), itemstore.ItemUpdate{
		ID:       existing.ID,
		AttrsSet: true,
		Attrs:    attrsJSON,
	}); err != nil {
		s.log.ErrorContext(r.Context(), "更新米家绑定属性失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "保存设备绑定失败")
		return
	}

	// 自动触发一次真实连接探测
	probeOut := probeResponse{OK: false, Code: "INTERNAL", Message: "当前设备层不支持连接探测"}
	if prober, ok := s.commands.(ItemProber); ok {
		bindingAny := map[string]any{
			"model":    binding["model"],
			"deviceId": binding["deviceId"],
			"ip":       binding["ip"],
		}
		if outcome, probeErr := prober.Probe(r.Context(), driver, bindingAny); probeErr == nil {
			probeOut = probeResponse{OK: outcome.OK, Code: outcome.Code, Message: outcome.Message}
		} else {
			probeOut = probeResponse{OK: false, Code: "DEVICE_UNAVAILABLE", Message: "已保存绑定，但自动探测未通过"}
		}
	}

	writeJSON(w, http.StatusOK, bindMijiaResponse{
		Binding: binding,
		Probe:   probeOut,
	})
}
