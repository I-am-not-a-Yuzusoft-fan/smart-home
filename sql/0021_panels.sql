-- Dedicated passwordless principals let us retire the old adult session
-- atomically and reuse the normal membership, grants and session revocation.
BEGIN;
ALTER TABLE guest_invite ADD COLUMN IF NOT EXISTS panel boolean NOT NULL DEFAULT false;
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS panel boolean NOT NULL DEFAULT false;
ALTER TABLE app_user DROP CONSTRAINT IF EXISTS panel_is_restricted;
ALTER TABLE app_user ADD CONSTRAINT panel_is_restricted CHECK (
 NOT panel OR (role='member' AND password_hash='!' AND household_id IS NOT NULL
 AND access_policy @> '{"restricted":true}' AND access_policy->>'expiresAt' IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS panel_household_idx ON app_user(household_id) WHERE panel;
COMMIT;
