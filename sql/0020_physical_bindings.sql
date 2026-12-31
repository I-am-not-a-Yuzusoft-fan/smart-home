-- One physical target has one item in a deployment group, so it also has a
-- single command lease, safety history and authorized household. Neither a
-- familiar room name nor the private IP of a different router identifies it.
-- Pause the old writer and let outstanding device calls finish before rollout.
BEGIN;
LOCK TABLE item IN SHARE ROW EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION physical_target_key(kind text, attrs jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
 WITH identity AS (
  SELECT NULLIF(lower(regexp_replace(CASE kind
    WHEN 'mijia_desk_lamp' THEN attrs #>> '{binding,deviceId}'
    WHEN 'homekit_desk_lamp' THEN attrs #>> '{binding,accessoryId}'
   END, '^[[:space:]]+|[[:space:]]+$', '', 'g')), '') AS identifier
 )
 SELECT CASE WHEN identifier IS NOT NULL THEN
   encode(sha256(convert_to(kind || ':' || CASE
    WHEN kind='mijia_desk_lamp' AND identifier ~ '^[0-9]+$'
      THEN coalesce(nullif(ltrim(identifier,'0'),''),'0')
    ELSE identifier END, 'UTF8')), 'hex') END
 FROM identity
$$;

-- Do not transfer a live lease by deleting or rebinding the item. Physical
-- admission and polling take a short row lock in this same order.
CREATE OR REPLACE FUNCTION guard_physical_binding()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND OLD.type_key=NEW.type_key AND OLD.household_id=NEW.household_id
   AND (OLD.attrs->'binding') IS NOT DISTINCT FROM (NEW.attrs->'binding') THEN
   RETURN NEW;
 END IF;
 IF EXISTS(SELECT 1 FROM control_device d WHERE d.item_id=OLD.id
      AND d.lease_owner IS NOT NULL AND d.lease_until>clock_timestamp()) THEN
   RAISE EXCEPTION USING ERRCODE='55P03', CONSTRAINT='physical_binding_busy',
      MESSAGE='设备正在执行或采样，请等待完成后再变更绑定。迁移前须停写并等待占用结束。';
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS guard_physical_binding ON item;
CREATE TRIGGER guard_physical_binding BEFORE DELETE OR UPDATE OF attrs,type_key,household_id ON item
 FOR EACH ROW WHEN (OLD.type_key IN ('mijia_desk_lamp','homekit_desk_lamp'))
 EXECUTE FUNCTION guard_physical_binding();

-- Preserve every ambiguous legacy binding in an operator-only table. Remove
-- only the live binding on every side, including the oldest record. No home
-- is a default winner. 0018 also invalidates grants for the removed binding.
CREATE TABLE IF NOT EXISTS physical_binding_quarantine (
 item_id uuid PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
 household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE,
 original_binding jsonb NOT NULL,
 quarantined_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON physical_binding_quarantine FROM PUBLIC;

WITH targets AS (
 SELECT id,household_id,attrs->'binding' AS binding,physical_target_key(type_key,attrs) AS target
 FROM item WHERE type_key IN ('mijia_desk_lamp','homekit_desk_lamp')
), saved AS (
 INSERT INTO physical_binding_quarantine(item_id,household_id,original_binding)
 SELECT id,household_id,binding FROM targets
 WHERE target IN (SELECT target FROM targets WHERE target IS NOT NULL GROUP BY target HAVING count(*)>1)
 ON CONFLICT (item_id) DO NOTHING RETURNING item_id
)
UPDATE item i SET attrs=i.attrs-'binding',updated_at=clock_timestamp()
FROM saved WHERE i.id=saved.item_id;

-- Concurrent inserts, QR confirmation, layout undo and updates all hit this
-- invariant. PostgreSQL allows multiple NULLs for unbound devices.
CREATE UNIQUE INDEX IF NOT EXISTS physical_target_owner
 ON item(physical_target_key(type_key,attrs))
 WHERE type_key IN ('mijia_desk_lamp','homekit_desk_lamp');
COMMIT;
