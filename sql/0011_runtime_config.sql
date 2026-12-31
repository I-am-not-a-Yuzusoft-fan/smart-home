-- 持久化加密运行期配置（个人外部 LLM API 配置、米家台灯 token 与云会话）。
-- 跨无状态容器冷启动保留；按 deploy_epoch（重新部署自动失效）与 last_active_at（7 天未登录过期）自动清理。
CREATE TABLE IF NOT EXISTS runtime_secret_config (
    namespace      TEXT        NOT NULL,
    config_key     TEXT        NOT NULL,
    owner_user_id  UUID        NULL,
    deploy_epoch   TEXT        NOT NULL,
    ciphertext     BYTEA       NOT NULL,
    last_active_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (namespace, config_key)
);

CREATE INDEX IF NOT EXISTS idx_runtime_secret_owner
    ON runtime_secret_config (owner_user_id);

CREATE INDEX IF NOT EXISTS idx_runtime_secret_active
    ON runtime_secret_config (last_active_at);
