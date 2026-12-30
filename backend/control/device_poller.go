package control

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

// DevicePoller 定期轮询实现了 device.StatePoller 的已绑定真实设备（如米家台灯），
// 当用户在物理按键或外部 App 上开关/调光时，按「单一写入点（写库 → 广播）」同步到所有 Web 端。
type DevicePoller struct {
	pool        *pgxpool.Pool
	registry    *device.Registry
	broadcaster Broadcaster
	log         *slog.Logger
	timeout     time.Duration

	// running 防止上一轮慢请求尚未返回时下一轮定时 tick 叠并发打爆设备/云接口。
	running sync.Mutex
}

// NewDevicePoller 构造真实设备状态轮询器。
func NewDevicePoller(pool *pgxpool.Pool, registry *device.Registry, broadcaster Broadcaster, log *slog.Logger) *DevicePoller {
	return &DevicePoller{
		pool:        pool,
		registry:    registry,
		broadcaster: broadcaster,
		log:         log,
		timeout:     5 * time.Second,
	}
}

// Poll 扫描所有已绑定且驱动支持 StatePoller 的设备，拉取实测状态并回传变化项。
func (p *DevicePoller) Poll(ctx context.Context) error {
	if p == nil || p.pool == nil || p.registry == nil {
		return nil
	}
	if !p.running.TryLock() {
		return nil
	}
	defer p.running.Unlock()

	q := storegen.New(p.pool)
	types, err := q.ListItemTypes(ctx)
	if err != nil {
		return err
	}
	driverByType := make(map[string]string, len(types))
	for _, t := range types {
		if t.Driver.Valid {
			driverByType[t.Key] = strings.TrimSpace(t.Driver.String)
		}
	}

	type polledItem struct {
		id          uuid.UUID
		householdID uuid.UUID
		typeKey     string
		attrs       json.RawMessage
	}
	rows, err := p.pool.Query(ctx, `SELECT id, household_id, type_key, attrs FROM item`)
	if err != nil {
		return err
	}
	var items []polledItem
	for rows.Next() {
		var id, hh pgtype.UUID
		var it polledItem
		if err := rows.Scan(&id, &hh, &it.typeKey, &it.attrs); err != nil {
			rows.Close()
			return err
		}
		it.id = uuid.UUID(id.Bytes)
		it.householdID = uuid.UUID(hh.Bytes)
		items = append(items, it)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	for _, item := range items {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		driverName := driverByType[item.typeKey]
		if driverName == "" || driverName == "simulator" {
			continue
		}
		drv, ok := p.registry.Get(driverName)
		if !ok {
			continue
		}
		poller, ok := drv.(device.StatePoller)
		if !ok {
			continue
		}
		binding := bindingOf(item.attrs)
		if len(binding) == 0 {
			continue
		}
		if _, hasHH := binding["householdId"]; !hasHH && item.householdID != uuid.Nil {
			binding["householdId"] = item.householdID.String()
		}

		pollCtx, cancel := context.WithTimeout(ctx, p.timeout)
		reported, err := poller.PollState(pollCtx, binding)
		cancel()
		if err != nil {
			// 设备离线或尚未扫码建立云会话时静默跳过，避免刷屏或覆盖已有状态。
			continue
		}
		if len(reported) == 0 {
			continue
		}

		if err := p.applyReportedState(ctx, item.householdID, item.id, reported); err != nil && p.log != nil {
			p.log.WarnContext(ctx, "同步设备轮询状态失败", "itemId", item.id.String(), "err", err)
		}
	}
	return nil
}

func (p *DevicePoller) applyReportedState(ctx context.Context, householdID, itemID uuid.UUID, reported map[string]any) error {
	now := time.Now()
	q := storegen.New(p.pool)
	tx, err := p.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	txq := q.WithTx(tx)

	changed := make([]StateMessage, 0, len(reported))
	for key, val := range reported {
		encoded, err := json.Marshal(val)
		if err != nil {
			continue
		}
		same := false
		if current, err := txq.GetState(ctx, storegen.GetStateParams{
			ItemID:        pgUUID(itemID),
			CapabilityKey: key,
		}); err == nil {
			var old any
			if json.Unmarshal(current.Value, &old) == nil {
				same = jsonEqual(old, val)
			}
		}
		if same {
			continue
		}
		if err := txq.UpsertState(ctx, storegen.UpsertStateParams{
			ItemID:        pgUUID(itemID),
			CapabilityKey: key,
			Value:         encoded,
			Source:        "device",
			UpdatedAt:     pgTime(now),
		}); err != nil {
			return err
		}
		if err := txq.InsertHistory(ctx, storegen.InsertHistoryParams{
			ItemID:        pgUUID(itemID),
			CapabilityKey: key,
			Value:         encoded,
			Source:        "device",
			RecordedAt:    pgTime(now),
		}); err != nil {
			return err
		}
		changed = append(changed, StateMessage{
			HouseholdID:   householdID,
			ItemID:        itemID,
			CapabilityKey: key,
			Value:         val,
			Source:        "device",
			UpdatedAt:     now,
		})
	}

	if len(changed) == 0 {
		return nil
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	if p.broadcaster != nil {
		for _, msg := range changed {
			p.broadcaster.Broadcast(msg)
		}
	}
	if p.log != nil {
		p.log.InfoContext(ctx, "检测到设备外部状态变化并已同步", "itemId", itemID.String(), "changedCount", len(changed))
	}
	return nil
}
