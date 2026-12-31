-- 0012_households.sql —— 多家庭组隔离（Household Multi-Tenancy）
-- 1. 新增 household 表（管理员注册时自动建家庭并生成唯一 invite_token）
-- 2. app_user 新增 household_id（普通成员注册时为空，绑定家庭后写入；既有演示账号 zhang/li 归入默认家庭）
-- 3. 户型、房间、物品、场景、执行记录、命令台账、底图按 household_id 完全隔离

BEGIN;

CREATE TABLE IF NOT EXISTS household (
    id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    name         text        NOT NULL,
    invite_token text        NOT NULL UNIQUE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);

-- 默认演示家庭：既有 zhang（管理员）与 li（家庭成员）及初始演示户型/设备归入此家庭
INSERT INTO household (id, name, invite_token)
VALUES ('00000000-0000-4000-8000-000000000001', '默认示例家庭', 'HOME-DEMO-2026')
ON CONFLICT (id) DO NOTHING;

-- ── 账号关联家庭 ─────────────────────────────────────────────
ALTER TABLE app_user
    ADD COLUMN IF NOT EXISTS household_id uuid REFERENCES household(id) ON DELETE SET NULL;

-- 既有演示账号与迁移前已有账号自动归入默认家庭
UPDATE app_user
SET household_id = '00000000-0000-4000-8000-000000000001'
WHERE household_id IS NULL
  AND username IN ('zhang', 'li');

CREATE INDEX IF NOT EXISTS app_user_household_idx ON app_user (household_id);

-- ── 平面图端点与墙体 ─────────────────────────────────────────
ALTER TABLE corner
    ADD COLUMN IF NOT EXISTS household_id uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
    REFERENCES household(id) ON DELETE CASCADE;

DROP INDEX IF EXISTS corner_xy_uniq;
CREATE UNIQUE INDEX IF NOT EXISTS corner_household_xy_uniq ON corner (household_id, x, y);
CREATE INDEX IF NOT EXISTS corner_household_idx ON corner (household_id);

ALTER TABLE wall
    ADD COLUMN IF NOT EXISTS household_id uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
    REFERENCES household(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS wall_household_idx ON wall (household_id);

-- ── 房间命名与物品 ───────────────────────────────────────────
ALTER TABLE room_name
    ADD COLUMN IF NOT EXISTS household_id uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
    REFERENCES household(id) ON DELETE CASCADE;

ALTER TABLE item
    ADD COLUMN IF NOT EXISTS household_id uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
    REFERENCES household(id) ON DELETE CASCADE;

-- 先解除 item.room_hash 对旧单列主键的引用，再把 room_name 主键升级为 (household_id, polygon_hash)
ALTER TABLE item DROP CONSTRAINT IF EXISTS item_room_hash_fkey;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'room_name'::regclass AND contype = 'p' AND conname = 'room_name_pkey'
    ) THEN
        ALTER TABLE room_name DROP CONSTRAINT room_name_pkey;
    END IF;
    ALTER TABLE room_name ADD CONSTRAINT room_name_pkey PRIMARY KEY (household_id, polygon_hash);
EXCEPTION WHEN duplicate_table OR duplicate_object THEN
    NULL;
END $$;

CREATE INDEX IF NOT EXISTS item_household_idx ON item (household_id);
CREATE INDEX IF NOT EXISTS item_household_type_idx ON item (household_id, type_key);

-- ── 平面图版本号（每家庭一行）────────────────────────────────
ALTER TABLE plan_meta
    ADD COLUMN IF NOT EXISTS household_id uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
    REFERENCES household(id) ON DELETE CASCADE;

ALTER TABLE plan_meta DROP CONSTRAINT IF EXISTS plan_meta_id_check;
ALTER TABLE plan_meta DROP CONSTRAINT IF EXISTS plan_meta_pkey;
ALTER TABLE plan_meta ADD CONSTRAINT plan_meta_pkey PRIMARY KEY (household_id);

-- ── 底图（每家庭一行）────────────────────────────────────────
ALTER TABLE plan_underlay
    ADD COLUMN IF NOT EXISTS household_id uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
    REFERENCES household(id) ON DELETE CASCADE;

ALTER TABLE plan_underlay DROP CONSTRAINT IF EXISTS plan_underlay_id_check;
ALTER TABLE plan_underlay DROP CONSTRAINT IF EXISTS plan_underlay_pkey;
ALTER TABLE plan_underlay ADD CONSTRAINT plan_underlay_pkey PRIMARY KEY (household_id);

-- ── 场景、执行记录与命令台账 ─────────────────────────────────
ALTER TABLE mode
    ADD COLUMN IF NOT EXISTS household_id uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
    REFERENCES household(id) ON DELETE CASCADE;

ALTER TABLE mode DROP CONSTRAINT IF EXISTS mode_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS mode_household_name_uniq ON mode (household_id, name);
CREATE INDEX IF NOT EXISTS mode_household_idx ON mode (household_id);

ALTER TABLE run
    ADD COLUMN IF NOT EXISTS household_id uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
    REFERENCES household(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS run_household_idx ON run (household_id, started_at DESC);

ALTER TABLE command_log
    ADD COLUMN IF NOT EXISTS household_id uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'
    REFERENCES household(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS command_log_household_idx ON command_log (household_id, created_at DESC);

COMMIT;
