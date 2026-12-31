-- One scanned device per deployment, even when its model is read-only.
-- Reuse the canonical Mi identifier (including leading-zero normalization)
-- from 0020. This extra index is additive. Older blue revisions and layout
-- undo also go through it. Do not rewrite any existing bindings.
BEGIN;
ALTER TABLE item_type ADD COLUMN IF NOT EXISTS mijia_identity boolean NOT NULL DEFAULT false;

-- An old client may list a newly installed household template as a custom
-- type. Never let it turn a read-only identity into a simulator or driver.
CREATE OR REPLACE FUNCTION keep_mijia_identity_template()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.mijia_identity AND NEW IS DISTINCT FROM OLD THEN
  RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='mijia_identity_template',
    MESSAGE='A paired sensor template is read-only';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS keep_mijia_identity_template ON item_type;
CREATE TRIGGER keep_mijia_identity_template BEFORE UPDATE ON item_type
 FOR EACH ROW WHEN (OLD.mijia_identity)
 EXECUTE FUNCTION keep_mijia_identity_template();

-- Old clients may try to duplicate a template via their normal item API.
-- Check after layout undo has had a chance to restore the original binding.
CREATE OR REPLACE FUNCTION require_mijia_identity()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS (
   SELECT 1 FROM item i JOIN item_type t ON i.type_key=t.key
   WHERE i.id=NEW.id AND t.mijia_identity AND (
    (i.attrs #>> '{binding,mode}') IS DISTINCT FROM 'identity'
    OR NULLIF(btrim(i.attrs #>> '{binding,deviceId}'),'') IS NULL
    OR (i.attrs #>> '{binding,householdId}') IS DISTINCT FROM i.household_id::text)
 ) THEN
  RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='mijia_identity_required',
    MESSAGE='A sensor identity requires a matching household binding';
 END IF;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS require_mijia_identity ON item;
CREATE CONSTRAINT TRIGGER require_mijia_identity AFTER INSERT OR UPDATE OF attrs,type_key,household_id ON item
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (NEW.type_key ~ '(^|:)mijia_(sensor_th|sensor_pir|sensor_lux|door_sensor)$')
 EXECUTE FUNCTION require_mijia_identity();

CREATE UNIQUE INDEX IF NOT EXISTS mijia_link_owner ON item
 (physical_target_key('mijia_desk_lamp',attrs))
 WHERE type_key='mijia_desk_lamp'
 OR (type_key ~ '(^|:)mijia_(sensor_th|sensor_pir|sensor_lux|door_sensor)$'
     AND attrs #>> '{binding,mode}' = 'identity');
COMMIT;
