-- An activation identifies one continuous serving period, not just a build.
BEGIN;
ALTER TABLE deployment_guard ADD COLUMN IF NOT EXISTS activation bigint NOT NULL DEFAULT 1;
CREATE OR REPLACE FUNCTION next_micro_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.active_channel IS DISTINCT FROM NEW.active_channel THEN
   NEW.activation:=OLD.activation+1;
   NEW.modified_at:=clock_timestamp();
   DELETE FROM action_preview;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS next_micro_release ON deployment_guard;
CREATE TRIGGER next_micro_release BEFORE UPDATE OF active_channel ON deployment_guard
 FOR EACH ROW EXECUTE FUNCTION next_micro_release();

-- A new physical target on an existing item requires fresh household consent.
CREATE OR REPLACE FUNCTION revoke_rebound_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE app_user SET access_revision=access_revision+1,
    access_policy=jsonb_set(access_policy,'{grants}',COALESCE((
     SELECT jsonb_agg(g) FROM jsonb_array_elements(access_policy->'grants') g WHERE g->>'itemId'<>OLD.id::text
    ),'[]'::jsonb))
 WHERE household_id=OLD.household_id AND access_policy->'grants' @> jsonb_build_array(jsonb_build_object('itemId',OLD.id));
 DELETE FROM guest_invite WHERE household_id=OLD.household_id AND access_policy->'grants' @> jsonb_build_array(jsonb_build_object('itemId',OLD.id));
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS revoke_rebound_item ON item;
CREATE TRIGGER revoke_rebound_item AFTER UPDATE OF attrs ON item FOR EACH ROW
 WHEN ((OLD.attrs->'binding') IS DISTINCT FROM (NEW.attrs->'binding')) EXECUTE FUNCTION revoke_rebound_item();
COMMIT;
