package api

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"

	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

// StateEnvelope 是 WS 上唯一的消息形状：v 版本、seq 单调递增、type 与 payload 决定语义。
// 契约见 docs/deliverables/04-详细设计说明书.md `3.2。
type StateEnvelope struct {
	V       int    `json:"v"`
	Seq     uint64 `json:"seq"`
	Type    string `json:"type"`
	Payload any    `json:"payload"`
}

// StateView 是快照与增量共用的状态形状。itemId 一律用 UUID 字符串：
// 快照里给字节数组、增量里给字符串，前端按 `itemId:capabilityKey` 建键就会对不上。
type StateView struct {
	ItemID        string    `json:"itemId"`
	CapabilityKey string    `json:"capabilityKey"`
	Value         any       `json:"value"`
	Source        string    `json:"source"`
	TS            time.Time `json:"ts"`
}

type snapshotPayload struct {
	States []StateView `json:"states"`
}

// Each connection owns a bounded mailbox. Only its writer handles I/O and
// sequence numbers. Backpressure never holds another household's write lock.
type client struct {
	householdID uuid.UUID
	queue       chan StateEnvelope
	cancel      context.CancelFunc
}
type Hub struct {
	pool        *pgxpool.Pool
	queries     *storegen.Queries
	conns       sync.Map
	broadcastMu sync.Mutex
	onConnect   func()
	validate    func(context.Context, Account, string) (bool, error)
}

func NewHub(queries *storegen.Queries) *Hub {
	return &Hub{queries: queries}
}

// SetPool 注入数据库连接池以支持按家庭组隔离读取初始 WS 状态快照。
func (h *Hub) SetPool(pool *pgxpool.Pool) {
	h.pool = pool
}

// SetOnConnect 注册新客户端完成快照握手后的回调（例如立即触发一次真实设备状态轮询）。
func (h *Hub) SetOnConnect(fn func()) {
	h.broadcastMu.Lock()
	h.onConnect = fn
	h.broadcastMu.Unlock()
}

// HasSubscribers 返回当前是否至少有一个在线前端 WebSocket 连接。
func (h *Hub) HasSubscribers() bool {
	if h == nil {
		return false
	}
	found := false
	h.conns.Range(func(_, _ any) bool {
		found = true
		return false
	})
	return found
}

func (h *Hub) listHouseholdStates(ctx context.Context, hhID uuid.UUID) ([]storegen.CapabilityState, error) {
	if h.pool != nil {
		rows, err := h.pool.Query(ctx, `
			SELECT cs.item_id, cs.capability_key, cs.value, cs.source, cs.updated_at
			FROM capability_state cs
			JOIN item i ON i.id = cs.item_id
			WHERE i.household_id = $1
			ORDER BY cs.item_id, cs.capability_key
		`, pgtype.UUID{Bytes: hhID, Valid: true})
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		out := make([]storegen.CapabilityState, 0)
		for rows.Next() {
			var s storegen.CapabilityState
			if err := rows.Scan(&s.ItemID, &s.CapabilityKey, &s.Value, &s.Source, &s.UpdatedAt); err != nil {
				return nil, err
			}
			out = append(out, s)
		}
		return out, rows.Err()
	}
	return h.queries.ListAllStates(ctx)
}

func (h *Hub) ServeWS(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	ctx, cancel := context.WithCancel(conn.CloseRead(r.Context()))
	defer cancel()
	hh := itemstore.HouseholdFrom(ctx)
	a, _ := AccountFrom(ctx)
	sid, _ := ctx.Value(sessionKey{}).(string)
	c := &client{householdID: hh, queue: make(chan StateEnvelope, 128), cancel: cancel}
	// Register before the read. Timestamps suppress older queued events if
	// the corresponding write was already visible in the snapshot.
	h.conns.Store(c, struct{}{})
	defer h.conns.Delete(c)
	var seq uint64
	write := func(kind string, p any) bool {
		body, e := json.Marshal(StateEnvelope{V: 1, Seq: seq, Type: kind, Payload: p})
		if e != nil {
			return false
		}
		cctx, end := context.WithTimeout(ctx, 3*time.Second)
		defer end()
		if conn.Write(cctx, websocket.MessageText, body) != nil {
			return false
		}
		seq++
		return true
	}
	active := func() bool {
		if h.validate == nil {
			return true
		}
		qctx, end := context.WithTimeout(ctx, 2*time.Second)
		defer end()
		ok, e := h.validate(qctx, a, sid)
		if e != nil {
			return false
		}
		if !ok {
			write("access_changed", struct{}{})
			_ = conn.Close(websocket.StatusCode(4403), "access changed")
		}
		return ok
	}
	key := func(v StateView) string { return v.ItemID + ":" + v.CapabilityKey }
	seen := map[string]time.Time{}
	refresh := func(initial bool) bool {
		qctx, end := context.WithTimeout(ctx, 3*time.Second)
		defer end()
		rows, e := h.listHouseholdStates(qctx, hh)
		if e != nil {
			return false
		}
		latest := make(map[string]time.Time, len(rows))
		states := make([]StateView, 0, len(rows))
		changed := initial
		for _, row := range rows {
			id := uuid.UUID(row.ItemID.Bytes)
			if !itemstore.CanViewItem(ctx, id) {
				continue
			}
			v := StateView{ItemID: id.String(), CapabilityKey: row.CapabilityKey, Source: row.Source, TS: row.UpdatedAt.Time}
			if json.Unmarshal(row.Value, &v.Value) != nil {
				continue
			}
			if !seen[key(v)].Equal(v.TS) {
				changed = true
			}
			latest[key(v)] = v.TS
			states = append(states, v)
		}
		if !active() {
			return false
		}
		if !changed && len(latest) == len(seen) {
			return true
		}
		seen = latest
		return write("snapshot", snapshotPayload{States: states})
	}
	if !refresh(true) {
		return
	}
	h.broadcastMu.Lock()
	onConnect := h.onConnect
	h.broadcastMu.Unlock()
	if onConnect != nil {
		go onConnect()
	}
	// Reconcile external changes, e.g. a reconnect served by the other
	// revision, and invalidate even idle sessions. No idle instance polling.
	tick := time.NewTicker(1500 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if !refresh(false) {
				return
			}
		case event := <-c.queue:
			if !active() {
				return
			}
			switch v := event.Payload.(type) {
			case StateView:
				id, e := uuid.Parse(v.ItemID)
				if e != nil || !itemstore.CanViewItem(ctx, id) {
					continue
				}
				if ts, ok := seen[key(v)]; ok && v.TS.Before(ts) {
					continue
				}
				seen[key(v)] = v.TS
			case RunStepView:
				if itemstore.Restricted(ctx) {
					continue
				}
			}
			if !write(event.Type, event.Payload) {
				return
			}
		}
	}
}

// RunStepView 是 WS 上 type="run_step" 的负载形状，驱动前端执行时间线实时刷新。
type RunStepView struct {
	RunID      string     `json:"runId"`
	NodeID     string     `json:"nodeId"`
	Path       string     `json:"path"`
	Alias      string     `json:"alias,omitempty"`
	Status     string     `json:"status"`
	Error      string     `json:"error,omitempty"`
	Note       string     `json:"note,omitempty"`
	RunStatus  string     `json:"runStatus,omitempty"`
	StartedAt  *time.Time `json:"startedAt,omitempty"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
}

// BroadcastRunStep 把场景步骤状态变化推给所属家庭的在线连接，与 state 共用同一单调 seq。
func (h *Hub) BroadcastRunStep(message control.RunStepMessage) {
	hhID := message.HouseholdID
	if hhID == uuid.Nil {
		hhID = itemstore.DefaultHouseholdID
	}
	h.broadcast(hhID, "run_step", RunStepView{
		RunID:      message.RunID.String(),
		NodeID:     message.NodeID,
		Path:       message.Path,
		Alias:      message.Alias,
		Status:     message.Status,
		Error:      message.Error,
		Note:       message.Note,
		RunStatus:  message.RunStatus,
		StartedAt:  message.StartedAt,
		FinishedAt: message.FinishedAt,
	})
}

// Broadcast 把一次落库的结果推给所属家庭的在线连接。编号由连接的写循环分配。
func (h *Hub) Broadcast(message control.StateMessage) {
	hhID := message.HouseholdID
	if hhID == uuid.Nil {
		hhID = itemstore.DefaultHouseholdID
	}
	h.broadcast(hhID, "state", StateView{
		ItemID:        message.ItemID.String(),
		CapabilityKey: message.CapabilityKey,
		Value:         message.Value,
		Source:        message.Source,
		TS:            message.UpdatedAt,
	})
}

func (h *Hub) broadcast(targetHousehold uuid.UUID, msgType string, payload any) {
	env := StateEnvelope{V: 1, Type: msgType, Payload: payload}
	h.conns.Range(func(k, _ any) bool {
		c := k.(*client)
		if c.householdID == targetHousehold {
			select {
			case c.queue <- env:
			default:
				// A lagging client reconnects and receives a fresh snapshot.
				h.conns.Delete(c)
				c.cancel()
			}
		}
		return true
	})
}
