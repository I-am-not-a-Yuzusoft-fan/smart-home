package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image/jpeg"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/homeharness"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
)

// Consent covers this request only, including at most one tool observation
// or layout repair. The model never receives a session, DB ID or write token.
type inferenceInput struct {
	ExpectedKeyRevision string            `json:"expectedKeyRevision,omitempty"`
	ContextRoutineID    *uuid.UUID        `json:"contextRoutineId,omitempty"`
	Dialogue            bool              `json:"dialogue,omitempty"`
	EditingRoutineID    *uuid.UUID        `json:"editingRoutineId,omitempty"`
	EditingPreview      *routineRevision  `json:"editingPreview,omitempty"`
	Canvas              *gen.EditorCanvas `json:"canvas,omitempty"`
	Mode                string            `json:"mode"`
	Personal            *bool             `json:"personal,omitempty"`
	Provider            string            `json:"provider"`
	Model               string            `json:"model"`
	Prompt              string            `json:"prompt"`
	Consent             bool              `json:"consent"`
	Inventory           bool              `json:"inventory"`
	Memory              bool              `json:"memory"`
	History             []string          `json:"history"`
	Draft               *agentPlan        `json:"draft"`
	Image               string            `json:"image"`
	ImageConsent        bool              `json:"imageConsent"`
}

// Sharing the editor grants a layout-only item index for moves, never a state lookup.
func (in inferenceInput) moveInventory() bool {
	return in.Mode == "agent" && in.Canvas != nil && in.Canvas.Items != nil && len(*in.Canvas.Items) > 0
}

type inferenceJob struct {
	in             inferenceInput
	account        Account
	data           agentDashboard
	layoutRevision int64
	priorPreview   *dotRoutine
}

func strictJSON(r io.Reader, dst any) bool {
	d := json.NewDecoder(r)
	d.DisallowUnknownFields()
	return d.Decode(dst) == nil && d.Decode(new(any)) == io.EOF
}

func (s *Server) infer(w http.ResponseWriter, r *http.Request) {
	var in inferenceInput
	if !strictJSON(http.MaxBytesReader(w, r.Body, maxChatBody), &in) || !validCanvas(in.Canvas) || len(in.Image) > 180<<10 || len(in.History) > policy.MaxHistoryTurns || strings.TrimSpace(in.Prompt) == "" || utf8.RuneCountInString(in.Prompt) > 500 || (in.Mode != "agent" && in.Mode != "dot") {
		writeError(w, 400, gen.VALIDATIONFAILED, "任务格式或附件大小无效。")
		return
	}
	if _, ok := policy.HistorySize(in.Provider, in.Model, in.History); !ok {
		writeError(w, 413, gen.VALIDATIONFAILED, "本轮对话超过模型可接收的历史容量，请减少附带内容。")
		return
	}
	for _, line := range in.History {
		if utf8.RuneCountInString(line) > maxDotTurnRunes || strings.TrimSpace(line) == "" {
			writeError(w, 400, gen.VALIDATIONFAILED, "对话过长。")
			return
		}
	}
	if !in.Consent || (in.Image != "") != in.ImageConsent {
		writeError(w, 403, gen.FORBIDDEN, "请先确认本次外发内容。")
		return
	}
	// Decode the request before taking a database connection.
	s.agent(func(a *agentRequest) (any, error) {
		t := a.tools
		if a.req.Header.Get("X-Agent-Editor") == "1" && (in.Mode != "agent" || in.Memory || in.Inventory || in.Image == "") {
			return nil, agentDenied()
		}
		if !t.Enabled || a.account.Panel || a.account.Policy.Restricted || in.Mode == "dot" && !t.Dot ||
			in.Canvas != nil && (a.account.Role != "admin" || !t.Trace || in.Canvas.Items != nil && !t.Inventory) ||
			in.Inventory && !t.Inventory || in.Memory && (!t.Memory || in.Mode != "dot") ||
			(in.Draft != nil || in.Image != "") && (in.Mode != "agent" || !t.Trace || a.account.Role != "admin") ||
			in.Image != "" && in.Draft == nil {
			return nil, agentDenied()
		}
		if homeharness.Withdrawn(in.Prompt) {
			return inferenceResult{Tool: "reply", Text: homeharness.WithdrawReply}, nil
		}
		j := &inferenceJob{in: in, account: a.account, data: agentDashboard{Tools: t, Now: a.now}}
		if p := in.Draft; p != nil {
			if len(p.Walls) > 100 || len(p.Items) > 100 || len(p.Rooms) > 64 || !p.Automatic || p.Append && len(p.Walls) > 0 {
				return nil, agentInvalid("无效的导入草稿。")
			}
			if (p.Append || len(p.Items) > 0 || len(p.Rooms) > 0) && !t.Import {
				return nil, agentDenied()
			}
			version, err := a.checkDraft(*p)
			if err != nil {
				return nil, err
			}
			j.layoutRevision = version
		}
		if in.Inventory || in.moveInventory() || in.Memory {
			value, err := a.dashboard()
			if err != nil {
				return nil, err
			}
			j.data = value.(agentDashboard)
			if !in.Inventory && !in.moveInventory() {
				j.data.Items = nil
			}
			if len(j.data.Items) > 100 {
				return nil, agentInvalid("清单超过 100 件，请取消分享清单。")
			}
		}
		if in.EditingPreview != nil {
			if err := j.takePreview(a); err != nil {
				return nil, err
			}
		}
		return j, nil
	})(w, r)
}

// Each verification has a fresh, short transaction. A model that stalls
// cannot hold the deployment guard, block revocation, or consume the pool.
func (j *inferenceJob) verify(ctx context.Context, r *http.Request, accounts *PGAccounts, s *Server, plan *agentPlan) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	sid, _ := ctx.Value(sessionKey{}).(string)
	if current, err := s.current(ctx, j.account, sid); err != nil || !current || !agentEnabled() {
		return agentDenied()
	}
	tx, err := accounts.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	a := &agentRequest{ctx: ctx, tx: tx, req: r, account: j.account, user: j.account.ID, home: *j.account.HouseholdID, group: s.options.Group}
	if err = a.load(); err != nil {
		return err
	}
	if j.in.Draft != nil {
		current, err := a.checkDraft(*j.in.Draft)
		if err != nil {
			return err
		}
		if current != j.layoutRevision {
			return agentStale()
		}
	}
	if plan != nil {
		_, err = a.prepareLayout(*plan)
		if err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func previewJPEG(data string) (string, error) {
	if data == "" {
		return "", nil
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(data)
	if err != nil {
		return "", err
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfg.Width > 1024 || cfg.Height > 1024 || cfg.Width == 0 || cfg.Height == 0 {
		return "", errors.New("size")
	}
	img, err := jpeg.Decode(bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	var clean bytes.Buffer
	if err = jpeg.Encode(&clean, img, &jpeg.Options{Quality: 80}); err != nil || clean.Len() > 135<<10 {
		return "", errors.New("image")
	}
	return base64.StdEncoding.EncodeToString(clean.Bytes()), nil
}

func (s *Server) runInference(w http.ResponseWriter, r *http.Request, accounts *PGAccounts, j *inferenceJob) {
	release, err := s.modelTasks.acquire(r.Context())
	if err != nil {
		writeError(w, 503, gen.INTERNAL, "模型繁忙，请稍后重试或使用本地处理。")
		return
	}
	defer release()
	ctx, cancel := context.WithTimeout(r.Context(), 22*time.Second)
	defer cancel()
	r = r.WithContext(ctx)
	image, err := previewJPEG(j.in.Image)
	if err != nil {
		writeError(w, 400, gen.VALIDATIONFAILED, "图片无效或过大，请裁剪后重试。")
		return
	}
	historyBytes, _ := policy.HistorySize(j.in.Provider, j.in.Model, j.in.History)
	var feedback any
	var evidence *modelObservation
	var explain *proposalFeedback
	finishRecovery := func(step int, raw json.RawMessage) {
		out := j.recovery(explain, raw, evidence, step)
		s.groundDotReply(ctx, j, &out)
		if j.verify(ctx, r, accounts, s, nil) != nil {
			writeError(w, 409, gen.CONFLICT, "权限或户型已变化，结果已丢弃。")
			return
		}
		writeJSON(w, 200, out)
	}
	llm, e := s.selectedModel(r, j.in.Provider, j.in.Model, j.in.Personal, j.in.ExpectedKeyRevision)
	for step := 1; step <= 2; step++ {
		if e != nil || !llm.Configured() || llm.Provider() != j.in.Provider || llm.Model() != j.in.Model || !agentEnabled() || step > 1 && !llm.current(s, r) {
			writeError(w, 409, gen.CONFLICT, "模型或渠道已更新，请重新预览。")
			return
		}
		if image != "" && !llm.Vision() {
			writeError(w, 400, gen.VALIDATIONFAILED, "此模型仅支持文字和几何数据。")
			return
		}
		var task []byte
		var system string
		if explain != nil {
			task, err = j.explanationTask(explain)
			system = explainProposal
		} else {
			task, err = j.payload(feedback)
			system = j.instructions()
		}
		if problem, ok := err.(*agentError); ok {
			writeError(w, problem.status, problem.code, problem.message)
			return
		}
		if err != nil || len(task)-historyBytes > 64<<10 {
			writeError(w, 400, gen.VALIDATIONFAILED, "外发上下文过大，请精简后重试。")
			return
		}
		if j.verify(ctx, r, accounts, s, nil) != nil {
			writeError(w, 409, gen.CONFLICT, "权限或户型已变化，请重新打开对话。")
			return
		}
		if !s.externalBudget(w, r) {
			return
		}
		var raw json.RawMessage
		if functions := j.dotFunctions(evidence != nil); j.conversational() && (explain != nil || len(functions) == 0) {
			// Plain conversation and a rejected proposal's explanation have
			// no tool execution path. Accept ordinary text just like Agent chat.
			guide := dotChatGuide
			if explain != nil {
				guide = explainProposal
			}
			var reply string
			reply, err = llm.Chat(ctx, guide, nil, string(task), false)
			if err == nil {
				raw, err = dotTextReply(reply)
			}
		} else if len(functions) > 0 && llm.Provider() != "custom" {
			raw, err = llm.CompleteWithTools(ctx, j.dotFunctionGuide(), string(task), functions)
		} else {
			raw, err = llm.CompleteJSON(ctx, system, string(task), image)
		}
		if ctx.Err() == nil && !llm.current(s, r) {
			writeError(w, 409, gen.CONFLICT, "模型或密钥已变化，本轮结果已丢弃。")
			return
		}
		if err != nil {
			if reason := j.repairable(err); reason != nil {
				if step == 1 {
					explain = reason
					continue
				}
				finishRecovery(step, nil)
				return
			}
			if j.conversational() {
				if evidence != nil && ctx.Err() == nil {
					finishRecovery(step, nil)
					return
				}
				writeError(w, 502, gen.INTERNAL, dotServiceProblem(err))
				return
			}
			writeError(w, 502, gen.INTERNAL, "模型不可用或未返回有效 JSON。没有执行操作，可改用本地处理。")
			return
		}
		if explain != nil {
			finishRecovery(step, raw)
			return
		}
		proposal, observation, err := j.interpret(raw)
		if err != nil {
			if reason := j.repairable(err); reason != nil {
				if step == 1 {
					explain = reason
					continue
				}
				finishRecovery(step, nil)
				return
			}
		}
		if err == nil {
			proposal.Evidence = evidence
			s.groundDotReply(ctx, j, &proposal)
			err = j.verify(ctx, r, accounts, s, proposal.Draft)
			var invalid *agentError
			if err != nil && proposal.Draft != nil && errors.As(err, &invalid) && invalid.status == 400 {
				observation = map[string]any{"rejected": raw, "layoutError": invalid.message}
				err = nil
			} else if err != nil {
				writeError(w, 409, gen.CONFLICT, "权限或户型已变化，结果已丢弃。")
				return
			}
			if observation == nil {
				if proposal.Tool == "switch" && s.relativeHalfConflict(ctx, j.account.HouseholdID, j.in.Prompt, proposal.ItemID, proposal.Capability, proposal.Value) {
					proposal = inferenceResult{Tool: "reply", Text: relativeHalfFeedback}
				}
				proposal.Steps = step
				if proposal.Evidence == nil {
					proposal.Evidence = evidence
				}
				writeJSON(w, 200, proposal)
				return
			}
			if j.conversational() && step == 2 && evidence != nil {
				finishRecovery(step, nil)
				return
			}
			if proposal.Tool == "read" && step == 1 {
				fields, ok := observation.(map[string]any)
				readings, readErr := s.readForModel(ctx, *j.account.HouseholdID, proposal.ItemID)
				if readErr != nil || !ok {
					writeError(w, 503, gen.INTERNAL, "暂时无法读取设备状态，请稍后再试。")
					return
				}
				values := map[string]json.RawMessage{}
				at := map[string]time.Time{}
				sources := map[string]string{}
				for _, reading := range readings {
					values[reading.Key] = reading.Value
					at[reading.Key] = reading.At.In(j.data.Now.Location())
					sources[reading.Key] = reading.Source
				}
				for _, item := range j.data.Items {
					if item.ID.String() == proposal.ItemID {
						evidence = &modelObservation{Name: item.Name, Room: item.Room, Readings: readings}
						break
					}
				}
				fields["readings"], fields["observedAt"], fields["sources"] = values, at, sources
				fields["on"] = values["on"]
			}
			feedback = observation
			continue
		}
		var problem *agentError
		if errors.As(err, &problem) {
			writeError(w, problem.status, problem.code, problem.message)
			return
		}
		break
	}
	writeError(w, 422, gen.VALIDATIONFAILED, "模型方案未通过校验，请补充描述。原数据未修改。")
}
