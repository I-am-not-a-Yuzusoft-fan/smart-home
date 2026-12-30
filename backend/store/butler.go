package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ButlerCommandRow 是 E4 习惯挖掘所需的真实成功操作日志投影。
type ButlerCommandRow struct {
	ItemID        uuid.UUID
	ItemName      string
	RoomName      string
	CapabilityKey string
	Target        json.RawMessage
	CreatedAt     time.Time
}

// ButlerStore 封装 E4 智能管家所需的数据层读写（不掺业务逻辑）。
type ButlerStore struct {
	pool *pgxpool.Pool
}

func NewButlerStore(pool *pgxpool.Pool) *ButlerStore {
	return &ButlerStore{pool: pool}
}

// ListRecentOkCommands 读取最近 days 天内执行成功的真实设备命令，供策略层挖掘习惯。
func (s *ButlerStore) ListRecentOkCommands(ctx context.Context, days int) ([]ButlerCommandRow, error) {
	return s.PersonalCommands(ctx, days, uuid.Nil)
}

// PersonalCommands mines only a single actor's successful manual actions.
func (s *ButlerStore) PersonalCommands(ctx context.Context, days int, user uuid.UUID) ([]ButlerCommandRow, error) {
	if days <= 0 {
		days = 30
	}
	hh := pgtype.UUID{Bytes: HouseholdFrom(ctx), Valid: true}
	rows, err := s.pool.Query(ctx, `
		SELECT cl.item_id, i.name, COALESCE(rn.name, ''), cl.capability_key, cl.target, cl.created_at
		FROM command_log cl
		JOIN item i ON i.id = cl.item_id AND i.household_id = $2
		LEFT JOIN room_name rn ON rn.polygon_hash = i.room_hash AND rn.household_id = i.household_id
		WHERE cl.household_id = $2
		  AND cl.status = 'ok' AND cl.source='manual'
 AND ($3::uuid='00000000-0000-0000-0000-000000000000' OR cl.created_by=$3)
 AND i.type_key NOT IN ('smart_plug','smart_lock')
		  AND cl.item_id IS NOT NULL
		  AND cl.capability_key IS NOT NULL
		  AND cl.created_at >= now() - make_interval(days => $1)
		ORDER BY cl.created_at DESC
		LIMIT 1000
	`, days, hh, user)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ButlerCommandRow, 0)
	for rows.Next() {
		var itemID pgtype.UUID
		var row ButlerCommandRow
		var created pgtype.Timestamptz
		if err := rows.Scan(&itemID, &row.ItemName, &row.RoomName, &row.CapabilityKey, &row.Target, &created); err != nil {
			return nil, err
		}
		if itemID.Valid {
			row.ItemID = uuid.UUID(itemID.Bytes)
		}
		row.CreatedAt = created.Time
		out = append(out, row)
	}
	return out, rows.Err()
}

// ListDismissedSuggestions 读取当前用户已忽略的习惯建议键集合。
func (s *ButlerStore) ListDismissedSuggestions(ctx context.Context, userID uuid.UUID) (map[string]bool, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT suggestion_key FROM butler_dismissed_suggestion WHERE user_id = $1
	`, pgtype.UUID{Bytes: userID, Valid: true})
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]bool)
	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			return nil, err
		}
		out[key] = true
	}
	return out, rows.Err()
}

// DismissSuggestion 持久化记录用户忽略的习惯建议（幂等）。
func (s *ButlerStore) DismissSuggestion(ctx context.Context, userID uuid.UUID, key string) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO butler_dismissed_suggestion (user_id, suggestion_key)
		VALUES ($1, $2)
		ON CONFLICT (user_id, suggestion_key) DO NOTHING
	`, pgtype.UUID{Bytes: userID, Valid: true}, key)
	return err
}
