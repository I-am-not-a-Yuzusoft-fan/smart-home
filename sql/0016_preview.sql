-- 只保留确认所需的摘要。口述内容、设备清单、模型响应均不入库。
BEGIN;
CREATE TABLE IF NOT EXISTS action_preview (
    token_hash bytea PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES login_session(id) ON DELETE CASCADE,
    household_id uuid NOT NULL REFERENCES household(id) ON DELETE CASCADE,
    revision bigint NOT NULL,
    digest bytea NOT NULL,
    expires_at timestamptz NOT NULL DEFAULT (now()+interval '5 minutes')
);
CREATE INDEX IF NOT EXISTS action_preview_session ON action_preview(session_id);
CREATE INDEX IF NOT EXISTS action_preview_expiry ON action_preview(expires_at);
CREATE INDEX IF NOT EXISTS personal_manual_history ON command_log(household_id,created_by,created_at DESC)
    WHERE status='ok' AND source='manual';
COMMIT;
