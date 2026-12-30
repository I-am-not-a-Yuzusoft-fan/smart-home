package control

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// YieldKey 精确到「某设备某能力」粒度（FR-5.9）。
type YieldKey struct {
	ItemID        uuid.UUID
	CapabilityKey string
}

// YieldEntry 记录一次手动接管的时刻与当时所在房间的环境基线读数。
type YieldEntry struct {
	ManualAt    time.Time
	HasBaseline bool
	Baseline    policy.EnvReadings
}

// YieldStore 保留本进程的手动接管快照。实际下发以数据库的 control_guard 为准。
type YieldStore struct {
	mu      sync.RWMutex
	entries map[YieldKey]YieldEntry
	nowFn   func() time.Time
}

func NewYieldStore() *YieldStore {
	return &YieldStore{
		entries: make(map[YieldKey]YieldEntry),
		nowFn:   time.Now,
	}
}

func (s *YieldStore) SetNowFunc(fn func() time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if fn == nil {
		s.nowFn = time.Now
		return
	}
	s.nowFn = fn
}

func (s *YieldStore) Now() time.Time {
	s.mu.RLock()
	fn := s.nowFn
	s.mu.RUnlock()
	return fn()
}

func (s *YieldStore) RecordManual(itemID uuid.UUID, capabilityKey string, baseline policy.EnvReadings, hasBaseline bool, at time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.entries[YieldKey{ItemID: itemID, CapabilityKey: capabilityKey}] = YieldEntry{
		ManualAt:    at,
		HasBaseline: hasBaseline,
		Baseline:    baseline,
	}
}

func (s *YieldStore) Get(itemID uuid.UUID, capabilityKey string) (YieldEntry, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	e, ok := s.entries[YieldKey{ItemID: itemID, CapabilityKey: capabilityKey}]
	return e, ok
}

func (s *YieldStore) Clear(itemID uuid.UUID, capabilityKey string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.entries, YieldKey{ItemID: itemID, CapabilityKey: capabilityKey})
}

func (s *YieldStore) ClearMany(keys []YieldKey) {
	if len(keys) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, k := range keys {
		delete(s.entries, k)
	}
}

type envQuerier interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

// A comfort decision requires a recent reading in the exact same home and
// room. An unassigned device has no room. Never substitute another sensor.
func readRoomEnvReadings(ctx context.Context, q envQuerier, roomHash pgtype.Text) (policy.EnvReadings, bool) {
	if !roomHash.Valid || roomHash.String == "" {
		return policy.EnvReadings{}, false
	}
	rows, err := q.Query(ctx, `WITH sensors AS (
   SELECT DISTINCT ON (type_key) id,type_key FROM item
   WHERE household_id=$1 AND room_hash=$2 AND type_key IN ('sensor_th','sensor_lux')
   ORDER BY type_key,id
 )
 SELECT s.type_key,cs.capability_key,cs.value FROM sensors s
 JOIN capability_state cs ON cs.item_id=s.id
 WHERE cs.updated_at BETWEEN now()-interval '60 seconds' AND now()+interval '5 seconds'
   AND cs.source='device'`, store.HouseholdFrom(ctx), roomHash.String)
	if err != nil {
		return policy.EnvReadings{}, false
	}
	defer rows.Close()
	var out policy.EnvReadings
	for rows.Next() {
		var typ, k string
		var v []byte
		if err := rows.Scan(&typ, &k, &v); err != nil {
			return policy.EnvReadings{}, false
		}
		var n *float64
		if json.Unmarshal(v, &n) != nil || n == nil {
			continue
		}
		switch {
		case typ == "sensor_th" && k == "temperature":
			out.Temperature = n
		case typ == "sensor_th" && k == "humidity":
			out.Humidity = n
		case typ == "sensor_lux" && k == "illuminance":
			out.Illuminance = n
		}
	}
	if rows.Err() != nil {
		return policy.EnvReadings{}, false
	}
	return out, out.Temperature != nil || out.Humidity != nil || out.Illuminance != nil
}
