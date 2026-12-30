#!/usr/bin/env bash
# 一键重置为空白户型演示环境：保留演示账号（zhang / li）与 24 项家具/设备类型模板，
# 清空墙体、门窗、房间、物品、设备状态/历史、场景与底图，供答辩现场即兴画图与布放演示。
# 用法：bash scripts/reset-empty.sh
# 恢复完整 6 房间演示数据：bash scripts/reset.sh
set -euo pipefail

DB_URL="${DB_URL:-postgres://postgres:spike@127.0.0.1:5433/smarthome?sslmode=disable}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if command -v psql >/dev/null 2>&1; then
  psql_cmd() { psql -X "$DB_URL" -q -v ON_ERROR_STOP=1 -c "$1"; }
  psql_scalar() { psql -X "$DB_URL" -tA -c "$1"; }
else
  command -v docker >/dev/null 2>&1 || {
    echo "既没有 psql，也没有 docker：装一个，或用 docker compose up -d db 后重试" >&2; exit 1; }
  psql_cmd() { docker compose exec -T db psql -U postgres -d smarthome -q -v ON_ERROR_STOP=1 -c "$1"; }
  psql_scalar() { docker compose exec -T db psql -U postgres -d smarthome -tA -c "$1"; }
fi

# 先跑完整迁移 + 基础种子，保证表结构与账号/24 模板定义永远与 sql/seed.sql 单一来源一致。
bash "$ROOT/scripts/reset.sh" >/dev/null

psql_cmd "
BEGIN;
TRUNCATE TABLE
  run_step,
  run,
  mode,
  command_log,
  state_history,
  capability_state,
  item,
  room_name,
  opening,
  wall,
  corner,
  plan_underlay,
  butler_dismissed_suggestion
CASCADE;
UPDATE plan_meta SET version = 1, updated_at = now() WHERE id = 1;
COMMIT;
"

summary="$(psql_scalar "
SELECT
  'users=' || (SELECT count(*) FROM app_user) ||
  ' item_types=' || (SELECT count(*) FROM item_type) ||
  ' walls=' || (SELECT count(*) FROM wall) ||
  ' items=' || (SELECT count(*) FROM item) ||
  ' modes=' || (SELECT count(*) FROM mode) ||
  ' plan_version=' || (SELECT version FROM plan_meta WHERE id = 1);
")"
echo "空白演示环境已就绪：$summary"
