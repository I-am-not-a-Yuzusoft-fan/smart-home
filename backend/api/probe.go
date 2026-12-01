package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// ItemProber 是控制层提供的连接探测入口；探测不是业务命令，不写状态/历史/命令日志。
type ItemProber interface {
	Probe(ctx context.Context, driver string, binding map[string]any) (control.ProbeOutcome, error)
}

// ItemPairer 是 HomeKit 等需要一次性配对的诊断入口；setupCode 不落库/不回显。
type ItemPairer interface {
	Pair(ctx context.Context, driver string, binding map[string]any, setupCode string) (control.ProbeOutcome, error)
}

type probeInput struct {
	Binding map[string]any `json:"binding"`
}

type probeResponse struct {
	OK      bool   `json:"ok"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message"`
}

// ProbeItem 用待保存的绑定测试连接（仅管理员）。
// binding 省略时使用物品已保存的 attrs.binding。
func (s *Server) ProbeItem(w http.ResponseWriter, r *http.Request) {
	if !requireAdmin(w, r) {
		return
	}
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "物品 id 不是合法的 uuid")
		return
	}
	var body probeInput
	if !decodeJSONBody(w, r, &body) {
		return
	}
	if containsCredentialKey(body.Binding) {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED,
			"探测请求不能包含 token、password 等凭据：凭据只放本地未入库配置")
		return
	}
	item, err := s.items.GetItem(r.Context(), id)
	if errors.Is(err, itemstore.ErrItemNotFound) {
		writeError(w, http.StatusNotFound, gen.NOTFOUND, "物品不存在")
		return
	}
	if err != nil {
		s.log.ErrorContext(r.Context(), "读取物品失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "连接探测失败")
		return
	}
	typ, err := s.itemTypes.GetItemType(r.Context(), item.TypeKey)
	if err != nil {
		s.log.ErrorContext(r.Context(), "读取类型模板失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "连接探测失败")
		return
	}
	if typ.Kind != "device" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "家具没有设备能力")
		return
	}
	driver := ""
	if typ.Driver != nil {
		driver = strings.TrimSpace(*typ.Driver)
	}
	// 模拟器没有网络连接；它的配置/诊断走 /api/sim/config。
	if driver == "" || driver == "simulator" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "该类型不需要网络连接探测")
		return
	}

	binding := body.Binding
	if binding == nil {
		binding = bindingFromAttrs(item.Attrs)
	}
	prober, ok := s.commands.(ItemProber)
	if !ok {
		writeError(w, http.StatusServiceUnavailable, gen.INTERNAL, "当前设备层不支持连接探测")
		return
	}
	outcome, err := prober.Probe(r.Context(), driver, binding)
	if err != nil {
		s.writeProbeError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, probeResponse{
		OK: outcome.OK, Code: outcome.Code, Message: outcome.Message,
	})
}

type pairInput struct {
	Binding   map[string]any `json:"binding"`
	SetupCode string         `json:"setupCode"`
}

// PairItem 完成 HomeKit 等设备的一次性配对（仅管理员）。
// setupCode 只用于本次请求，不落库、不回显、不写日志。
func (s *Server) PairItem(w http.ResponseWriter, r *http.Request) {
	if !requireAdmin(w, r) {
		return
	}
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "物品 id 不是合法的 uuid")
		return
	}
	var body pairInput
	if !decodeJSONBody(w, r, &body) {
		return
	}
	if containsCredentialKey(body.Binding) {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED,
			"配对请求的 binding 不能包含 token、password 等凭据")
		return
	}
	if strings.TrimSpace(body.SetupCode) == "" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "setupCode 不能为空")
		return
	}
	item, err := s.items.GetItem(r.Context(), id)
	if errors.Is(err, itemstore.ErrItemNotFound) {
		writeError(w, http.StatusNotFound, gen.NOTFOUND, "物品不存在")
		return
	}
	if err != nil {
		s.log.ErrorContext(r.Context(), "读取物品失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "配对失败")
		return
	}
	typ, err := s.itemTypes.GetItemType(r.Context(), item.TypeKey)
	if err != nil {
		s.log.ErrorContext(r.Context(), "读取类型模板失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "配对失败")
		return
	}
	if typ.Kind != "device" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "家具没有设备能力")
		return
	}
	driver := ""
	if typ.Driver != nil {
		driver = strings.TrimSpace(*typ.Driver)
	}
	if driver == "" || driver == "simulator" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "该类型不需要设备配对")
		return
	}
	binding := body.Binding
	if binding == nil {
		binding = bindingFromAttrs(item.Attrs)
	}
	pairer, ok := s.commands.(ItemPairer)
	if !ok {
		writeError(w, http.StatusServiceUnavailable, gen.INTERNAL, "当前设备层不支持配对")
		return
	}
	outcome, err := pairer.Pair(r.Context(), driver, binding, body.SetupCode)
	if err != nil {
		s.writeProbeError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, probeResponse{
		OK: outcome.OK, Code: outcome.Code, Message: outcome.Message,
	})
}

func (s *Server) writeProbeError(w http.ResponseWriter, r *http.Request, err error) {
	var commandErr *control.CommandError
	if errors.As(err, &commandErr) {
		status := http.StatusInternalServerError
		code := gen.INTERNAL
		switch commandErr.Code {
		case "NOT_FOUND":
			status, code = http.StatusNotFound, gen.NOTFOUND
		case "VALIDATION_FAILED":
			status, code = http.StatusBadRequest, gen.VALIDATIONFAILED
		case "DEVICE_UNAVAILABLE":
			status, code = http.StatusServiceUnavailable, gen.DEVICEUNAVAILABLE
		case "DEVICE_TIMEOUT":
			status, code = http.StatusServiceUnavailable, gen.DEVICETIMEOUT
		}
		writeError(w, status, code, commandErr.Message)
		return
	}
	s.log.ErrorContext(r.Context(), "连接探测失败", "err", err)
	writeError(w, http.StatusInternalServerError, gen.INTERNAL, "连接探测失败")
}

// bindingFromAttrs 只取 item.attrs.binding，忽略展示属性。
func bindingFromAttrs(raw json.RawMessage) map[string]any {
	if len(raw) == 0 {
		return nil
	}
	var attrs map[string]json.RawMessage
	if err := json.Unmarshal(raw, &attrs); err != nil {
		return nil
	}
	rawBinding, ok := attrs[control.BindingAttrsKey]
	if !ok {
		return nil
	}
	var binding map[string]any
	if err := json.Unmarshal(rawBinding, &binding); err != nil {
		return nil
	}
	return binding
}
