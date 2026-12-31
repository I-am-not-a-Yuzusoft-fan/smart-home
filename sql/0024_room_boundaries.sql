-- Track original wall identities while a room is open for editing. The polygon
-- hash remains the room key. Older revisions may leave this column NULL.
BEGIN;
ALTER TABLE room_name ADD COLUMN IF NOT EXISTS boundary_wall_ids uuid[];
COMMIT;
