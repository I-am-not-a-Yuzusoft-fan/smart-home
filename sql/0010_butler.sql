-- 0010_butler.sql —— E4 智能管家持久化已忽略的习惯建议（增量表，零破坏既有 schema）
CREATE TABLE IF NOT EXISTS butler_dismissed_suggestion (
  user_id        uuid        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  suggestion_key text        NOT NULL,
  dismissed_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, suggestion_key)
);
