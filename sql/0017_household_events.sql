-- Shared, request-driven inbox. It is not an emergency notification service.
BEGIN;
CREATE TABLE IF NOT EXISTS background_tick(job_id bigint PRIMARY KEY,next_at timestamptz NOT NULL);
ALTER TABLE household ADD COLUMN IF NOT EXISTS backup_id uuid REFERENCES app_user(id) ON DELETE SET NULL;
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS checkin_paused boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS household_event (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE,
 sender uuid REFERENCES app_user(id) ON DELETE CASCADE,
 recipient uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN ('arrived','safe','warning')),
 message text NOT NULL,
 status text NOT NULL DEFAULT 'sent' CHECK(status IN ('sent','delivered','accepted','resolved','withdrawn')),
 item_id uuid REFERENCES item(id) ON DELETE SET NULL,
 reason text,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 delivered_at timestamptz,
 accepted_by uuid REFERENCES app_user(id) ON DELETE SET NULL,
 accepted_at timestamptz,
 resolved_at timestamptz,
 CHECK ((kind='warning')=(sender IS NULL))
);
CREATE INDEX IF NOT EXISTS event_by_recipient ON household_event(household_id,recipient,created_at DESC);
CREATE INDEX IF NOT EXISTS event_by_sender ON household_event(household_id,sender,created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS event_dedupe ON household_event(household_id,item_id,reason)
 WHERE kind='warning' AND status<>'resolved';

CREATE OR REPLACE FUNCTION household_warning() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE summary text; why text; target item%ROWTYPE;
BEGIN
 SELECT * INTO target FROM item WHERE id=NEW.item_id;
 IF NOT FOUND THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='capability_state' THEN
    IF NEW.source<>'device' OR NEW.updated_at<now()-interval '60 seconds' THEN RETURN NEW; END IF;
    IF NEW.capability_key='overheated' AND NEW.value='true'::jsonb THEN
       summary:='设备报告过热，请停止重复操作并核对设备。';
       why:='overheat';
    ELSIF NEW.capability_key='device_temperature' AND jsonb_typeof(NEW.value)='number'
      AND jsonb_typeof(target.attrs->'maxDeviceTemperature')='number' THEN
       IF NEW.value::numeric < (target.attrs->'maxDeviceTemperature')::numeric THEN RETURN NEW; END IF;
       summary:='设备报告温度已达到配置上限，请核对设备。';
       why:='overheat';
    ELSE RETURN NEW; END IF;
 ELSE
    IF NEW.completed_at IS NULL OR NEW.status NOT IN ('failed','timeout') OR NEW.household_id<>target.household_id THEN RETURN NEW; END IF;
    summary:='操作未成功或缺少回执，请核对实际状态后再决定是否重试。';
    why:='delivery';
 END IF;
 INSERT INTO household_event(household_id,recipient,kind,item_id,reason,message)
 SELECT target.household_id,u.id,'warning',target.id,why,left(target.name,64)||' · '||summary
 FROM app_user u WHERE u.household_id=target.household_id AND u.role='admin'
 ORDER BY u.id LIMIT 1 ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS watch_device_risk ON capability_state;
CREATE TRIGGER watch_device_risk AFTER INSERT OR UPDATE ON capability_state FOR EACH ROW
 WHEN (NEW.capability_key IN ('overheated','device_temperature')) EXECUTE FUNCTION household_warning();
DROP TRIGGER IF EXISTS watch_delivery_failures ON command_log;
CREATE TRIGGER watch_delivery_failures AFTER INSERT OR UPDATE ON command_log FOR EACH ROW
 WHEN (NEW.status IN ('failed','timeout') AND NEW.completed_at IS NOT NULL) EXECUTE FUNCTION household_warning();

-- A former member cannot regain a prior conversation by rejoining. Changing the
-- nominated backup's entitlement also clears their future escalation rights.
CREATE OR REPLACE FUNCTION forget_household_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.household_id IS DISTINCT FROM OLD.household_id THEN
   DELETE FROM household_event WHERE household_id=OLD.household_id AND kind<>'warning' AND (sender=OLD.id OR recipient=OLD.id);
 END IF;
 IF NEW.household_id IS DISTINCT FROM OLD.household_id OR NEW.access_policy->>'restricted'='true' OR NEW.role='admin' THEN
   UPDATE household SET backup_id=NULL WHERE id=OLD.household_id AND backup_id=OLD.id;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS forget_household_recipient ON app_user;
CREATE TRIGGER forget_household_recipient AFTER UPDATE OF access_policy,household_id,role ON app_user FOR EACH ROW EXECUTE FUNCTION forget_household_delivery();
COMMIT;
