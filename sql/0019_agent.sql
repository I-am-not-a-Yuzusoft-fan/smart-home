-- Green channel only. All changes are additive and compatible with an older blue service.
BEGIN;

CREATE TABLE IF NOT EXISTS agent_profile (
    owner_id uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
    household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE,
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    tools jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(tools) = 'object'),
    learn_from timestamptz,
    -- Only the digest is retained. Neither image bytes nor draft geometry are persisted here.
    pending_id uuid,
    pending_digest bytea,
    pending_until timestamptz,
    PRIMARY KEY (owner_id, household_id)
);

CREATE TABLE IF NOT EXISTS agent_memo (
    owner_id uuid NOT NULL,
    household_id uuid NOT NULL,
    item_id uuid NOT NULL REFERENCES item(id) ON DELETE CASCADE,
    note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 200),
    remind_minute smallint CHECK (remind_minute >= 0 AND remind_minute < 1440),
    target_on boolean,
    muted boolean NOT NULL DEFAULT false,
    learn_after timestamptz,
    done_date date,
    snooze_until timestamptz,
    CHECK (target_on IS NULL OR remind_minute IS NOT NULL),
    PRIMARY KEY(owner_id, household_id, item_id),
    FOREIGN KEY (owner_id, household_id) REFERENCES agent_profile(owner_id, household_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS agent_memo_item_idx ON agent_memo(item_id);

-- Also runs on blue rollback, access restriction or membership changes.
-- Old grants and private notes must not return on a later rejoin.
CREATE OR REPLACE FUNCTION clear_departed_agent_profile() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM agent_profile WHERE owner_id=OLD.id AND household_id=OLD.household_id;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER agent_clear_departed
AFTER UPDATE OF household_id, role, access_policy ON app_user
FOR EACH ROW WHEN (OLD.household_id IS DISTINCT FROM NEW.household_id
    OR OLD.role IS DISTINCT FROM NEW.role
    OR NEW.access_policy @> '{"restricted":true}'::jsonb)
EXECUTE FUNCTION clear_departed_agent_profile();

-- Pausing green or rolling back must close every pending approval. On a
-- subsequent opt-in start the personal learning window from that opt-in,
-- excluding manual commands made while blue served the home.
CREATE OR REPLACE FUNCTION pause_agent_channel() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE agent_profile SET
        revision=revision+1, tools=jsonb_set(tools, '{enabled}', 'false'),
        learn_from=NULL, pending_id=NULL, pending_until=NULL, pending_digest=NULL
    WHERE tools @> '{"enabled":true}' OR learn_from IS NOT NULL OR pending_id IS NOT NULL;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER agent_pause_on_switch
AFTER UPDATE OF active_channel ON deployment_guard
FOR EACH ROW WHEN (OLD.active_channel='latest' AND NEW.active_channel<>'latest')
EXECUTE FUNCTION pause_agent_channel();

-- Never carry a previously approved target across a change of room or
-- integration. A household or type change makes this a different item.
CREATE OR REPLACE FUNCTION reset_moved_agent_item() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.household_id IS DISTINCT FROM NEW.household_id OR OLD.type_key IS DISTINCT FROM NEW.type_key THEN
        DELETE FROM agent_memo WHERE item_id=OLD.id;
    ELSIF OLD.room_hash IS DISTINCT FROM NEW.room_hash OR OLD.attrs->'binding' IS DISTINCT FROM NEW.attrs->'binding' THEN
        WITH changed AS (
            UPDATE agent_memo SET target_on=NULL WHERE item_id=OLD.id AND target_on IS NOT NULL
            RETURNING owner_id,household_id
        )
        UPDATE agent_profile p SET revision=revision+1, pending_id=NULL, pending_until=NULL, pending_digest=NULL
        FROM changed c WHERE p.owner_id=c.owner_id AND p.household_id=c.household_id;
    END IF;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER agent_reset_moved_item
AFTER UPDATE OF household_id, type_key, room_hash, attrs ON item
FOR EACH ROW EXECUTE FUNCTION reset_moved_agent_item();
COMMIT;
