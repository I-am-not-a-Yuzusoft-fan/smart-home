package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

var ErrLayoutChanged = errors.New("layout or referenced type changed")

// BeginLayout serializes writers on the current household only. Every writer
// takes this row before touching geometry, images or items, including undo.
func BeginLayout(ctx context.Context, pool *pgxpool.Pool) (pgx.Tx, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	hh := HouseholdFrom(ctx)
	if _, err = tx.Exec(ctx, "INSERT INTO plan_meta(id,household_id,version) VALUES(1,$1,1) ON CONFLICT(household_id) DO NOTHING", hh); err == nil {
		_, err = tx.Exec(ctx, "SELECT version FROM plan_meta WHERE household_id=$1 FOR UPDATE", hh)
	}
	if err != nil {
		_ = tx.Rollback(ctx)
		return nil, err
	}
	return tx, nil
}

func WithLayoutTx(ctx context.Context, pool *pgxpool.Pool, run func(pgx.Tx) error) error {
	tx, err := BeginLayout(ctx, pool)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := run(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func ExecLayout(ctx context.Context, pool *pgxpool.Pool, query string, args ...any) (pgconn.CommandTag, error) {
	var result pgconn.CommandTag
	err := WithLayoutTx(ctx, pool, func(tx pgx.Tx) error {
		var err error
		result, err = tx.Exec(ctx, query, args...)
		return err
	})
	return result, err
}

// 布局不包含设备绑定或实时数据。只有设备被删除再恢复时才需要这些值。
type itemRuntime struct {
	TypeKey string                       `json:"type_key"`
	Binding json.RawMessage              `json:"binding"`
	States  []storegen.UpsertStateParams `json:"states"`
}

type LayoutSnapshot struct {
	household pgtype.UUID
	layout    []byte
	items     map[string]itemRuntime
	image     []byte
	sha       string
}

func (s *LayoutSnapshot) Same(other *LayoutSnapshot) bool {
	return bytes.Equal(s.layout, other.layout)
}

func (s *LayoutSnapshot) UsesType(key string) bool {
	for _, item := range s.items {
		if item.TypeKey == key {
			return true
		}
	}
	return false
}

// 保留删除前最后一次绑定和状态，避免跨多步撤销或重置时恢复到旧设备。
func (s *LayoutSnapshot) RememberRemoved(before, after *LayoutSnapshot) {
	for id, item := range before.items {
		if _, exists := after.items[id]; exists {
			continue
		}
		if _, existed := s.items[id]; existed {
			s.items[id] = item
		}
	}
}

type rowReader interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func CaptureLayout(ctx context.Context, pool *pgxpool.Pool, previous *LayoutSnapshot) (*LayoutSnapshot, error) {
	return readLayout(ctx, pool, previous)
}

func readLayout(ctx context.Context, q rowReader, previous *LayoutSnapshot) (*LayoutSnapshot, error) {
	var s LayoutSnapshot
	var sha string
	if previous != nil {
		sha = previous.sha
	}
	hh := pgtype.UUID{Bytes: HouseholdFrom(ctx), Valid: true}
	// 同一条 SQL 取得当前家庭的一致视图；相同底图只保留一份字节。
	err := q.QueryRow(ctx, `
 SELECT jsonb_build_object(
  'corners',(SELECT COALESCE(jsonb_agg(c ORDER BY id),'[]') FROM corner c WHERE c.household_id = $2),
  'walls',(SELECT COALESCE(jsonb_agg(w ORDER BY id),'[]') FROM wall w WHERE w.household_id = $2),
  'openings',(SELECT COALESCE(jsonb_agg(o ORDER BY o.id),'[]') FROM opening o JOIN wall w ON w.id = o.wall_id WHERE w.household_id = $2),
  'rooms',(SELECT COALESCE(jsonb_agg(r ORDER BY polygon_hash),'[]') FROM room_name r WHERE r.household_id = $2),
  'items',(SELECT COALESCE(jsonb_agg((to_jsonb(i) - 'updated_at') ||
     jsonb_build_object('attrs',i.attrs - 'binding') ORDER BY id),'[]') FROM item i WHERE i.household_id = $2),
  'underlay',(SELECT to_jsonb(u) FROM (SELECT id,household_id,content_type,width_px,height_px,sha256,
    cm_per_px,offset_x_cm,offset_y_cm,rotation_deg,opacity,visible,updated_at FROM plan_underlay WHERE household_id = $2) u)
 )::text,
 (SELECT COALESCE(jsonb_object_agg(i.id,jsonb_build_object(
   'type_key',i.type_key,'binding',i.attrs->'binding','states',c.states)),'{}')
  FROM item i LEFT JOIN (SELECT item_id,jsonb_agg(cs) AS states FROM capability_state cs GROUP BY item_id) c
  ON c.item_id=i.id
  WHERE i.household_id = $2),
 COALESCE((SELECT sha256 FROM plan_underlay WHERE household_id = $2),''),
 (SELECT bytes FROM plan_underlay WHERE household_id = $2 AND sha256 <> $1)`, sha, hh).Scan(&s.layout, &s.items, &s.sha, &s.image)
	s.household = hh
	if err != nil {
		return nil, err
	}
	if previous != nil && s.sha == sha {
		s.image = previous.image
	}
	return &s, nil
}

// RestoreLayout 在锁内校验版本并返回实际替换的快照，供下一步重做使用。
func RestoreLayout(ctx context.Context, pool *pgxpool.Pool, expected, target *LayoutSnapshot) (*LayoutSnapshot, error) {
	var current *LayoutSnapshot
	hh := pgtype.UUID{Bytes: HouseholdFrom(ctx), Valid: true}
	if expected == nil || target == nil || expected.household != hh || target.household != hh {
		return nil, ErrLayoutChanged
	}
	err := WithLayoutTx(ctx, pool, func(tx pgx.Tx) error {
		var err error
		current, err = readLayout(ctx, tx, expected)
		if err != nil {
			return err
		}
		if !current.Same(expected) {
			return ErrLayoutChanged
		}

		// 仅恢复当前家庭变更的表，拖动家具时无需重建门窗、墙体或再次写入大图。
		var from, to map[string]json.RawMessage
		if err := json.Unmarshal(current.layout, &from); err != nil {
			return err
		}
		if err := json.Unmarshal(target.layout, &to); err != nil {
			return err
		}
		changed := func(key string) bool { return !bytes.Equal(from[key], to[key]) }
		walls := changed("walls") || changed("corners")
		rooms := changed("rooms")
		batch := &pgx.Batch{}
		if walls {
			// 解除当前家庭挂墙关系，避免级联删除仍存在的设备和实时状态。
			batch.Queue(`UPDATE item SET wall_id=NULL,wall_offset=NULL WHERE household_id=$1 AND wall_id IS NOT NULL`, hh)
			batch.Queue(`DELETE FROM wall WHERE household_id=$1`, hh)
			batch.Queue(`DELETE FROM corner WHERE household_id=$1`, hh)
			batch.Queue(`INSERT INTO corner SELECT * FROM jsonb_populate_recordset(NULL::corner,$1)`, to["corners"])
			batch.Queue(`INSERT INTO wall SELECT * FROM jsonb_populate_recordset(NULL::wall,$1)`, to["walls"])
		}
		if walls || changed("openings") {
			if !walls {
				batch.Queue(`DELETE FROM opening WHERE wall_id IN (SELECT id FROM wall WHERE household_id=$1)`, hh)
			}
			batch.Queue(`INSERT INTO opening SELECT * FROM jsonb_populate_recordset(NULL::opening,$1)`, to["openings"])
		}
		if rooms {
			batch.Queue(`DELETE FROM room_name WHERE household_id=$1`, hh)
			batch.Queue(`INSERT INTO room_name SELECT * FROM jsonb_populate_recordset(NULL::room_name,$1)`, to["rooms"])
		}
		if walls || rooms || changed("items") {
			batch.Queue(`DELETE FROM item WHERE household_id=$1 AND id NOT IN (SELECT id FROM jsonb_populate_recordset(NULL::item,$2))`, hh, to["items"])
			batch.Queue(`INSERT INTO item SELECT (jsonb_populate_record(NULL::item,
  row_data || jsonb_build_object('updated_at',now()))).* FROM jsonb_array_elements($1) row_data
 ON CONFLICT (id) DO UPDATE SET name=excluded.name,room_hash=excluded.room_hash,
 x=excluded.x,y=excluded.y,rotation=excluded.rotation,status=excluded.status,
 attrs=excluded.attrs || CASE WHEN item.attrs ? 'binding'
   THEN jsonb_build_object('binding',item.attrs->'binding') ELSE '{}'::jsonb END,
 wall_id=excluded.wall_id,wall_offset=excluded.wall_offset,updated_at=excluded.updated_at WHERE item.household_id=excluded.household_id`, to["items"])
		}
		if changed("underlay") {
			batch.Queue(`DELETE FROM plan_underlay WHERE household_id=$1`, hh)
			if target.sha != "" {
				batch.Queue(`INSERT INTO plan_underlay SELECT * FROM jsonb_populate_record(NULL::plan_underlay,
 $1::jsonb || jsonb_build_object('bytes',$2::bytea))`, to["underlay"], target.image)
			}
		}
		batch.Queue(`INSERT INTO plan_meta (id, household_id, version, updated_at) VALUES (1, $1, 2, now())
 ON CONFLICT (household_id) DO UPDATE SET version = plan_meta.version + 1, updated_at = now()`, hh)
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		// 仅为重新创建的物品补回删除时的初始值，绝不向设备发送历史指令。
		q := storegen.New(tx)
		for id, item := range target.items {
			if _, exists := current.items[id]; exists {
				continue
			}
			if len(item.Binding) > 0 && string(item.Binding) != "null" {
				if _, err := tx.Exec(ctx, `UPDATE item SET attrs=jsonb_set(attrs,'{binding}',$2::jsonb) WHERE id=$1 AND household_id=$3`, id, item.Binding, hh); err != nil {
					return err
				}
			}
			if err := initItemStates(ctx, q, item.States); err != nil {
				return err
			}
		}
		return nil
	})
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23503" && pgErr.ConstraintName == "item_type_key_fkey" {
		return nil, ErrLayoutChanged
	}
	return current, err
}
