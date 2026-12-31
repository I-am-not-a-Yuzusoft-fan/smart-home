package control

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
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

type pollItem struct {
	ID        uuid.UUID
	Household uuid.UUID
	Driver    string
	Attrs     json.RawMessage
	UpdatedAt time.Time
	Specs     []CapabilitySpec
}

// Poll bounds the number of outstanding driver calls. Claims live in the
// database, so neither another revision nor a local command races a sample.
func (p *DevicePoller) Poll(ctx context.Context) error {
	if p == nil || p.pool == nil || p.registry == nil || !p.running.TryLock() {
		return nil
	}
	defer p.running.Unlock()
	rows, err := p.pool.Query(ctx, `
  SELECT i.id,i.household_id,t.driver,i.attrs,i.updated_at,t.capabilities
  FROM item i JOIN item_type t ON t.key=i.type_key
  WHERE t.driver<>'' AND t.driver<>'simulator' AND i.attrs ? 'binding'
   AND to_regclass('physical_target_owner') IS NOT NULL
   AND (t.driver<>'mijia-lan' OR i.type_key='mijia_desk_lamp')
   AND (t.driver<>'homekit-lan' OR i.type_key='homekit_desk_lamp')
  ORDER BY i.household_id,i.id`)
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[pollItem])
	if err != nil {
		return err
	}
	jobs := make(chan pollItem, len(items))
	for _, it := range items {
		jobs <- it
	}
	close(jobs)
	var wg sync.WaitGroup
	for range min(len(items), 3) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for it := range jobs {
				if ctx.Err() != nil {
					return
				}
				if err := p.sample(store.WithHousehold(ctx, it.Household), it); err != nil && p.log != nil {
					p.log.WarnContext(ctx, "未能更新设备采样", "itemId", it.ID)
				}
			}
		}()
	}
	wg.Wait()
	return ctx.Err()
}

func (p *DevicePoller) sample(ctx context.Context, it pollItem) error {
	drv, ok := p.registry.Get(it.Driver)
	if !ok {
		return nil
	}
	poller, ok := drv.(device.StatePoller)
	if !ok {
		return nil
	}
	binding := scopedBinding(bindingOf(it.Attrs), it.Household)
	if len(binding) == 0 {
		return nil
	}
	owner := uuid.New()
	tag, err := p.pool.Exec(ctx, `INSERT INTO control_device(item_id,lease_owner,lease_until,last_poll_at)
 SELECT i.id,$3,clock_timestamp()+$4*interval '1 millisecond',clock_timestamp()
 FROM item i WHERE i.id=$1 AND i.household_id=$2 AND i.updated_at=$5 AND i.attrs=$6::jsonb
 FOR SHARE OF i
 ON CONFLICT(item_id) DO UPDATE SET lease_owner=excluded.lease_owner,lease_until=excluded.lease_until,last_poll_at=excluded.last_poll_at
 WHERE (control_device.lease_owner IS NULL OR control_device.lease_until<clock_timestamp())
 AND (control_device.last_poll_at IS NULL OR control_device.last_poll_at<clock_timestamp()-interval '1 second')`,
		it.ID, it.Household, owner, (p.timeout + finishTimeout + time.Second).Milliseconds(), it.UpdatedAt, it.Attrs)
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}

	readCtx, cancel := context.WithTimeout(ctx, p.timeout)
	reported, readErr := poller.PollState(readCtx, binding)
	if readCtx.Err() != nil {
		readErr = readCtx.Err()
	}
	cancel()
	at := time.Now()
	finish, stop := context.WithTimeout(context.WithoutCancel(ctx), finishTimeout)
	defer stop()
	tx, err := p.pool.Begin(finish)
	if err != nil {
		return err
	}
	defer tx.Rollback(finish)
	var valid bool
	err = tx.QueryRow(finish, `UPDATE control_device d SET lease_owner=NULL,lease_until=NULL
 FROM item i WHERE i.id=d.item_id AND d.item_id=$1 AND i.household_id=$2 AND d.lease_owner=$3
 RETURNING i.updated_at=$4 AND i.attrs=$5::jsonb`, it.ID, it.Household, owner, it.UpdatedAt, it.Attrs).Scan(&valid)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if !valid || readErr != nil || len(reported) == 0 {
		return tx.Commit(finish)
	}
	updates, err := saveSamples(finish, tx, it, reported, at)
	if err != nil {
		return err
	}
	if err = tx.Commit(finish); err != nil {
		return err
	}
	if p.broadcaster != nil {
		for _, u := range updates {
			p.broadcaster.Broadcast(u)
		}
	}
	return nil
}

func saveSamples(ctx context.Context, tx pgx.Tx, it pollItem, reported map[string]any, at time.Time) ([]StateMessage, error) {
	updates := make([]StateMessage, 0, len(it.Specs))
	for _, spec := range it.Specs {
		val, ok := reported[spec.Key]
		if !ok {
			continue
		}
		encoded, err := json.Marshal(val)
		if err != nil || json.Unmarshal(encoded, &val) != nil {
			continue
		}
		if _, _, ok := validateValue(val, &spec); !ok {
			continue
		}
		var changed, fresh bool
		err = tx.QueryRow(ctx, `SELECT value<>$3::jsonb,source='device' AND updated_at>clock_timestamp()-interval '25 seconds'
    FROM capability_state WHERE item_id=$1 AND capability_key=$2`, it.ID, spec.Key, encoded).Scan(&changed, &fresh)
		if errors.Is(err, pgx.ErrNoRows) {
			changed = true
		} else if err != nil {
			return nil, err
		}
		// Every successful poll updates liveness. Only post a fresh timestamp for
		// a stable value at heartbeat intervals to limit DB and socket traffic.
		if !changed && fresh {
			if _, err = tx.Exec(ctx, "UPDATE control_device SET last_read_at=$2 WHERE item_id=$1 AND last_read_at IS DISTINCT FROM $2", it.ID, at); err != nil {
				return nil, err
			}
			continue
		}
		if err = writeObservation(ctx, tx, it.ID, spec.Key, encoded, "device", at); err != nil {
			return nil, err
		}
		if changed && spec.Writable {
			// A wall switch has no authenticated operator. It nevertheless supersedes
			// an older scene, with a passive hold that no actor may silently consume.
			if _, err = tx.Exec(ctx, `INSERT INTO control_guard(item_id,capability_key,intent_at,manual_at)
     VALUES($1,$2,$3,$3)
     ON CONFLICT(item_id,capability_key) DO UPDATE SET intent_at=excluded.intent_at,
      manual_at=excluded.manual_at,manual_owner=NULL,baseline=NULL`, it.ID, spec.Key, at); err != nil {
				return nil, err
			}
		}
		updates = append(updates, StateMessage{HouseholdID: it.Household, ItemID: it.ID, CapabilityKey: spec.Key, Value: val, Source: "device", UpdatedAt: at})
	}
	return updates, nil
}
