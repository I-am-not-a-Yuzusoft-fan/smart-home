-- Shared quotas hold only a route label, pseudonymous scope and counters.
-- Never store addresses, questions, keys or invitation codes here.
BEGIN;
CREATE TABLE IF NOT EXISTS request_window(
    bucket text NOT NULL CHECK(length(bucket)<=64),
    subject uuid NOT NULL,
    renew_at timestamptz NOT NULL,
    used integer NOT NULL CHECK(used>0),
    PRIMARY KEY(bucket,subject)
);
CREATE INDEX IF NOT EXISTS request_budget_expiry ON request_window(renew_at);
COMMIT;
