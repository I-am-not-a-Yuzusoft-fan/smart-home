package api

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	openapi_types "github.com/oapi-codegen/runtime/types"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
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

func writeQRSessionError(w http.ResponseWriter, err error, fallback string) {
	switch {
	case errors.Is(err, mijialan.ErrQRSessionNotFound):
		writeError(w, http.StatusNotFound, gen.NOTFOUND, err.Error())
	case errors.Is(err, mijialan.ErrQRSessionForbidden):
		writeError(w, http.StatusForbidden, gen.FORBIDDEN, err.Error())
	case errors.Is(err, mijialan.ErrQRSessionBusy):
		writeError(w, http.StatusConflict, gen.CONFLICT, err.Error())
	case errors.Is(err, mijialan.ErrQRSessionNotReady), errors.Is(err, mijialan.ErrQRDeviceNotFound):
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, fallback)
	}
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
		writeQRSessionError(w, err, "查询扫码状态失败")
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

// CancelMijiaQRSession is idempotent and does not indicate whether another
// administrator is currently scanning. It cannot undo a committed binding.
func (s *Server) CancelMijiaQRSession(w http.ResponseWriter, r *http.Request, sessionId string) {
	if !requireAdmin(w, r) {
		return
	}
	if s.mijiaQR != nil {
		acct, _ := AccountFrom(r.Context())
		s.mijiaQR.DeleteSession(sessionId, acct.ID.String())
	}
	w.WriteHeader(http.StatusNoContent)
}

// BindMijiaItem updates an existing lamp through the same transaction as a new placement.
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
	chosen, finish, err := s.mijiaQR.AcquireDevice(body.SessionID, acct.ID.String(), body.DeviceID)
	if err != nil {
		writeQRSessionError(w, err, "读取扫码设备失败")
		return
	}
	defer finish(false)

	// Only the model held by the owner's live QR session can establish
	// compatibility. The device name and any client-side profile are untrusted.
	profile := chosen.Profile()
	if !profile.Bindable {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, profile.Reason)
		return
	}
	if profile.BindingMode != "control" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "此设备仅支持身份关联，不能绑定到米家智能台灯。")
		return
	}
	ctx := r.Context()
	home := itemstore.HouseholdFrom(ctx)
	binding, err := (mijiaPlacementInput{IP: body.IP}).binding(home, chosen)
	if err != nil {
		explainPlacement(w, err)
		return
	}
	attrs, err := json.Marshal(binding)
	if err != nil {
		writeError(w, 500, gen.INTERNAL, "无法保存扫码信息。")
		return
	}
	err = s.withScannedDevice(ctx, acct, body.SessionID, chosen, func(tx pgx.Tx) error {
		// Merge the binding into the locked, live attributes. Do not replace
		// attributes from a snapshot taken before waiting for this writer.
		tag, err := tx.Exec(ctx, `UPDATE item SET attrs=jsonb_set(attrs,'{binding}',$1::jsonb),updated_at=now()
            WHERE id=$2 AND household_id=$3 AND type_key=$4 AND jsonb_typeof(attrs)='object'`,
			attrs, uuid.UUID(id), home, profile.TypeKey)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return &agentError{409, gen.CONFLICT, "物品或设备类型已变化，未绑定。请重新读取画布。"}
		}
		return nil
	})
	if err != nil {
		writeScannedDeviceError(w, err)
		return
	}
	finish(true)
	writeJSON(w, http.StatusOK, bindMijiaResponse{Binding: binding, Probe: s.probePlacedLamp(ctx, binding)})
}
