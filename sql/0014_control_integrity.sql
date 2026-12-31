-- Stable / Agent 使用相同的表和状态，旧有命令、场景与关联记录不做破坏性重写。
BEGIN;

ALTER TABLE household ADD COLUMN IF NOT EXISTS quiet_start text NOT NULL DEFAULT '';
ALTER TABLE household ADD COLUMN IF NOT EXISTS quiet_end text NOT NULL DEFAULT '';
ALTER TABLE household ADD COLUMN IF NOT EXISTS quiet_volume integer NOT NULL DEFAULT 20 CHECK (quiet_volume BETWEEN 0 AND 100);

-- 同一 request_id 只返回首次确认的值。发生进程中断时，未完成请求保持结果待核实。
ALTER TABLE command_log ADD COLUMN IF NOT EXISTS applied_value jsonb;
ALTER TABLE command_log ADD COLUMN IF NOT EXISTS receipt_deadline timestamptz;
ALTER TABLE command_log ADD COLUMN IF NOT EXISTS run_id uuid;
ALTER TABLE run ADD COLUMN IF NOT EXISTS request_id uuid;
ALTER TABLE run ADD COLUMN IF NOT EXISTS executor_id uuid;
ALTER TABLE run ADD COLUMN IF NOT EXISTS deadline_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS run_receipt
    ON run(household_id, triggered_by, request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS run_live_by_mode
    ON run(household_id, mode_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS command_log_latest_item
    ON command_log(household_id,item_id,created_at DESC,id DESC);

-- 模拟时间只偏移传感器曲线。鉴权时段、保护与过期校验始终取真实时间。
CREATE TABLE IF NOT EXISTS simulation_clock (
    household_id uuid PRIMARY KEY REFERENCES household(id) ON DELETE CASCADE,
    offset_minutes bigint NOT NULL DEFAULT 0
);

-- 写命令、真机采样通过一次有期限的设备占用避开并发。设备等待不占用数据库连接。
CREATE TABLE IF NOT EXISTS control_device (
    item_id uuid PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
    lease_owner uuid,
    lease_until timestamptz,
    last_attempt_at timestamptz,
    last_read_at timestamptz,
    last_changed_at timestamptz,
    last_off_at timestamptz,
    last_poll_at timestamptz,
    simulated_occupied boolean,
    simulated_until timestamptz
);

-- 每个功能的最近用户意图、普通手动接管及用户显式保护，蓝绿发布时保留。
CREATE TABLE IF NOT EXISTS control_guard (
    item_id uuid NOT NULL REFERENCES item(id) ON DELETE CASCADE,
    capability_key text NOT NULL,
    intent_at timestamptz,
    manual_owner uuid REFERENCES app_user(id) ON DELETE SET NULL,
    manual_at timestamptz,
    baseline jsonb,
    hold_owner uuid REFERENCES app_user(id) ON DELETE SET NULL,
    hold_until timestamptz,
    PRIMARY KEY(item_id, capability_key)
);
-- 仅迁移初始演示家庭未改动的夜起场景。模拟灯先设亮度和色温，再开灯。
UPDATE mode
SET definition = jsonb_set(definition, '{steps}', jsonb_build_array(
        definition->'steps'->1, definition->'steps'->2, definition->'steps'->0
    )), updated_at=clock_timestamp()
WHERE household_id='00000000-0000-4000-8000-000000000001'
  AND id='00000000-0000-4000-8000-000000000504'
  AND name='夜起' AND run_mode='single'
  AND definition='{
     "version": 1,
     "guard": {
       "all": [
         {"itemId":"00000000-0000-4000-8000-000000000305","capability":"illuminance","op":"<","value":50}
       ]
     },
     "defaults": {"continueOnError": false},
     "steps": [
       {"nodeId":"n1","type":"action","alias":"微亮开灯","itemId":"00000000-0000-4000-8000-000000000301","capability":"on","value":true},
       {"nodeId":"n2","type":"action","alias":"亮度设为 8%","itemId":"00000000-0000-4000-8000-000000000301","capability":"brightness","value":8},
       {"nodeId":"n3","type":"action","alias":"暖色温 2700K","itemId":"00000000-0000-4000-8000-000000000301","capability":"color_temp","value":2700}
     ]
   }'::jsonb;
COMMIT;
