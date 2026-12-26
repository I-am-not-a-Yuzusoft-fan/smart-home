package api

import (
	"bytes"
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"
)

// 快照只在服务端产生和使用，客户端不能提供任意数据库行。
// 布局之外的实时状态不参与冲突判断，只在找回已删除的设备时补回。
type layoutSnapshot struct {
	layout, states []byte
	image          []byte
	sha            string
}

func (s *layoutSnapshot) same(other *layoutSnapshot) bool {
	return bytes.Equal(s.layout, other.layout)
}

type layoutStore interface {
	captureLayout(context.Context, *layoutSnapshot) (*layoutSnapshot, error)
	restoreLayout(context.Context, *layoutSnapshot, *layoutSnapshot) error
}

type rowReader interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func (p *PGPlan) captureLayout(ctx context.Context, previous *layoutSnapshot) (*layoutSnapshot, error) {
	return readLayout(ctx, p.pool, previous)
}

func readLayout(ctx context.Context, q rowReader, previous *layoutSnapshot) (*layoutSnapshot, error) {
	var s layoutSnapshot
	var sha string
	if previous != nil {
		sha = previous.sha
	}
	// 同一条 SQL 取得一致视图；相同底图只保留一份字节。
	err := q.QueryRow(ctx, `
 SELECT jsonb_build_object(
  'corners',(SELECT COALESCE(jsonb_agg(c ORDER BY id),'[]') FROM corner c),
  'walls',(SELECT COALESCE(jsonb_agg(w ORDER BY id),'[]') FROM wall w),
  'openings',(SELECT COALESCE(jsonb_agg(o ORDER BY id),'[]') FROM opening o),
  'rooms',(SELECT COALESCE(jsonb_agg(r ORDER BY polygon_hash),'[]') FROM room_name r),
  'items',(SELECT COALESCE(jsonb_agg(i ORDER BY id),'[]') FROM item i),
  'underlay',(SELECT to_jsonb(u) FROM (SELECT id,content_type,width_px,height_px,sha256,
    cm_per_px,offset_x_cm,offset_y_cm,rotation_deg,opacity,visible,updated_at FROM plan_underlay) u)
 )::text,
 (SELECT COALESCE(jsonb_agg(c),'[]') FROM capability_state c)::text,
 COALESCE((SELECT sha256 FROM plan_underlay),''),
 (SELECT bytes FROM plan_underlay WHERE sha256 <> $1)`, sha).Scan(&s.layout, &s.states, &s.sha, &s.image)
	if err != nil {
		return nil, err
	}
	if previous != nil && s.sha == sha {
		s.image = previous.image
	}
	return &s, nil
}

func (p *PGPlan) restoreLayout(ctx context.Context, expected, target *layoutSnapshot) error {
	return pgx.BeginFunc(ctx, p.pool, func(tx pgx.Tx) error {
		// 锁内复核所有布局数据，包括不会更新 plan_meta 的物品和房间操作。
		if _, err := tx.Exec(ctx, `LOCK TABLE plan_meta,corner,wall,opening,room_name,item,plan_underlay IN SHARE ROW EXCLUSIVE MODE`); err != nil {
			return err
		}
		current, err := readLayout(ctx, tx, expected)
		if err != nil {
			return err
		}
		if !current.same(expected) {
			return ErrPlanConflict
		}

		// 仅恢复变更的表，拖动家具时无需重建门窗、墙体或再次写入大图。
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
			// 解除挂墙关系，避免级联删除仍存在的设备和实时状态。
			batch.Queue(`UPDATE item SET wall_id=NULL,wall_offset=NULL WHERE wall_id IS NOT NULL`)
			batch.Queue(`DELETE FROM wall`)
			batch.Queue(`DELETE FROM corner`)
			batch.Queue(`INSERT INTO corner SELECT * FROM jsonb_populate_recordset(NULL::corner,$1)`, to["corners"])
			batch.Queue(`INSERT INTO wall SELECT * FROM jsonb_populate_recordset(NULL::wall,$1)`, to["walls"])
		}
		if walls || changed("openings") {
			if !walls {
				batch.Queue(`DELETE FROM opening`)
			}
			batch.Queue(`INSERT INTO opening SELECT * FROM jsonb_populate_recordset(NULL::opening,$1)`, to["openings"])
		}
		if rooms {
			batch.Queue(`DELETE FROM room_name`)
			batch.Queue(`INSERT INTO room_name SELECT * FROM jsonb_populate_recordset(NULL::room_name,$1)`, to["rooms"])
		}
		if walls || rooms || changed("items") {
			batch.Queue(`DELETE FROM item WHERE id NOT IN (SELECT id FROM jsonb_populate_recordset(NULL::item,$1))`, to["items"])
			batch.Queue(`INSERT INTO item SELECT * FROM jsonb_populate_recordset(NULL::item,$1)
 ON CONFLICT (id) DO UPDATE SET name=excluded.name,room_hash=excluded.room_hash,
 x=excluded.x,y=excluded.y,rotation=excluded.rotation,status=excluded.status,attrs=excluded.attrs,
 wall_id=excluded.wall_id,wall_offset=excluded.wall_offset,updated_at=excluded.updated_at`, to["items"])
			batch.Queue(`INSERT INTO capability_state SELECT * FROM jsonb_populate_recordset(NULL::capability_state,$1)
 ON CONFLICT DO NOTHING`, target.states)
		}
		if changed("underlay") {
			batch.Queue(`DELETE FROM plan_underlay`)
			if target.sha != "" {
				batch.Queue(`INSERT INTO plan_underlay SELECT * FROM jsonb_populate_record(NULL::plan_underlay,
 $1::jsonb || jsonb_build_object('bytes',$2::bytea))`, to["underlay"], target.image)
			}
		}
		batch.Queue(`UPDATE plan_meta SET version=version+1,updated_at=now() WHERE id=1`)
		return tx.SendBatch(ctx, batch).Close()
	})
}
