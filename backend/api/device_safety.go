package api

import (
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
)

func (s *Server) GetItemSafety(w http.ResponseWriter, r *http.Request) {
	s.itemSafety(w, r, nil)
}

func (s *Server) SetItemSafety(w http.ResponseWriter, r *http.Request) {
	var body struct {
		CapabilityKey     string `json:"capabilityKey"`
		Minutes           *int   `json:"minutes"`
		SimulatedOccupied *bool  `json:"simulatedOccupied"`
	}
	if !decodeJSONBody(w, r, &body) {
		return
	}
	if body.Minutes == nil {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "请指定持续时间")
		return
	}
	s.itemSafety(w, r, &control.SafetyChange{CapabilityKey: body.CapabilityKey, Minutes: *body.Minutes, SimulatedOccupied: body.SimulatedOccupied})
}

func (s *Server) itemSafety(w http.ResponseWriter, r *http.Request, change *control.SafetyChange) {
	a, ok := AccountFrom(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, gen.UNAUTHENTICATED, "未登录")
		return
	}
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "设备编号无效")
		return
	}
	h, ok := s.commands.(*control.Handler)
	if !ok || h == nil {
		writeError(w, http.StatusServiceUnavailable, gen.INTERNAL, "设备监测未就绪")
		return
	}
	ctx := r.Context()
	if change != nil {
		err = h.UpdateSafety(ctx, uuid.UUID(a.ID), id, *change)
		if err == nil && change.CapabilityKey == "occupied" && change.Minutes == 0 && s.sensors != nil {
			err = s.sensors.Refresh(ctx)
		}
	}
	var status control.SafetyStatus
	if err == nil {
		status, err = h.Safety(ctx, uuid.UUID(a.ID), id)
	}
	if err != nil {
		var ce *control.CommandError
		if !errors.As(err, &ce) {
			s.log.ErrorContext(ctx, "查询或更新设备保护失败", "err", err)
			writeError(w, http.StatusInternalServerError, gen.INTERNAL, "无法核实保护状态，请刷新后重试")
			return
		}
		switch ce.Code {
		case "FORBIDDEN":
			writeError(w, http.StatusForbidden, gen.FORBIDDEN, ce.Message)
		case "NOT_FOUND":
			writeError(w, http.StatusNotFound, gen.NOTFOUND, ce.Message)
		case "CONFLICT":
			writeError(w, http.StatusConflict, gen.CONFLICT, ce.Message)
		default:
			writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, ce.Message)
		}
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, http.StatusOK, status)
}
