-- Blue and green share these additive tables. Do not drop them on rollback.
BEGIN;
-- #95 fresh installs seeded accounts after migration 0012. Match both reserved IDs and names.
UPDATE app_user SET household_id='00000000-0000-4000-8000-000000000001'
 WHERE household_id IS NULL AND (
   (id='00000000-0000-4000-8000-000000000001' AND username='zhang') OR
   (id='00000000-0000-4000-8000-000000000002' AND username='li')
 );
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS access_revision bigint NOT NULL DEFAULT 1;
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS access_policy jsonb NOT NULL DEFAULT '{"restricted":false,"grants":[]}';
ALTER TABLE household ADD COLUMN IF NOT EXISTS time_zone text NOT NULL DEFAULT 'Asia/Shanghai';
CREATE TABLE IF NOT EXISTS login_session (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_session_user_idx ON login_session (user_id, expires_at);
CREATE INDEX IF NOT EXISTS login_session_expiry_idx ON login_session (expires_at);
CREATE TABLE IF NOT EXISTS guest_invite (
  token_hash bytea PRIMARY KEY,
  household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  access_policy jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guest_invite_household_idx ON guest_invite (household_id, expires_at);
CREATE TABLE IF NOT EXISTS household_access_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE,
  actor_id uuid,
  member_id uuid,
  event text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS access_event_household_idx ON household_access_event (household_id,created_at DESC);

-- Revocation survives moving back to the old room or undoing a deletion.
CREATE OR REPLACE FUNCTION invalidate_device_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.room_hash IS NOT DISTINCT FROM OLD.room_hash
    AND NEW.household_id=OLD.household_id AND OLD.type_key=NEW.type_key THEN RETURN NEW; END IF;
  UPDATE app_user SET access_revision = access_revision + 1,
    access_policy = jsonb_set(access_policy,'{grants}',COALESCE((
      SELECT jsonb_agg(g) FROM jsonb_array_elements(access_policy->'grants') g WHERE g->>'itemId' <> OLD.id::text
    ),'[]'::jsonb))
    WHERE household_id = OLD.household_id AND access_policy->'grants' @> jsonb_build_array(jsonb_build_object('itemId',OLD.id));
  DELETE FROM guest_invite WHERE household_id=OLD.household_id
    AND access_policy->'grants' @> jsonb_build_array(jsonb_build_object('itemId',OLD.id));
  IF TG_OP='UPDATE' THEN RETURN NEW; END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS revoke_moved_item ON item;
CREATE TRIGGER revoke_moved_item AFTER DELETE OR UPDATE OF room_hash, household_id, type_key ON item
  FOR EACH ROW EXECUTE FUNCTION invalidate_device_grant();

CREATE TABLE IF NOT EXISTS deployment_guard (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  group_id text NOT NULL,
  active_channel text NOT NULL CHECK (active_channel IN ('stable','latest','paused')),
  modified_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
