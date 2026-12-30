#!/usr/bin/env bash
# 一次性重建演示数据：drop schema → 建表 → seed
# 用途：演示前恢复到已知状态；也用来验证「十秒重建」这条验收标准。
# 前提：数据库可达（docker compose up -d db 之后）。
set -euo pipefail

DB_URL="${DB_URL:-postgres://postgres:spike@127.0.0.1:5433/smarthome?sslmode=disable}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# This destructive helper belongs exclusively to the local demo and CI.
# The API's migration job is the only supported upgrade path for a real group.
if [[ -n "${K_SERVICE:-}${K_JOB:-}${CLOUD_RUN_JOB:-}${MICRO_GROUP:-}" || "${DEMO_MODE:-true}" != true ]]; then
  echo "当前环境不是本机演示环境，已拒绝重置。" >&2
  exit 1
fi
local_url='^postgres(ql)?://([^/@?#]*@)?(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?/[A-Za-z0-9_-]+(\?sslmode=disable)?$'
if [[ ! "$DB_URL" =~ $local_url || -n "${PGHOSTADDR:-}${PGSERVICE:-}" ]]; then
  echo "仅可重置回环地址上的独立演示库。" >&2
  exit 1
fi
if ! command -v psql >/dev/null 2>&1 && [[ "$DB_URL" != 'postgres://postgres:spike@127.0.0.1:5433/smarthome?sslmode=disable' ]]; then
  echo "指定了本机自选端口，请安装 psql 以核对目标库。" >&2
  exit 1
fi

# 两条通路：装了 psql 就直接连；没装（Windows 队友常见）就走容器内的 psql。
# 容器回退仅允许默认的本机 compose 演示库。
if command -v psql >/dev/null 2>&1; then
  psql_cmd() { psql -X "$DB_URL" -q -v ON_ERROR_STOP=1 -c "$1"; }
  psql_file() { psql -X "$DB_URL" -q -v ON_ERROR_STOP=1 -f "$1"; }
  psql_scalar() { psql -X "$DB_URL" -tA -c "$1"; }
else
  command -v docker >/dev/null 2>&1 || {
    echo "既没有 psql，也没有 docker：装一个，或用 docker compose up -d db 后重试" >&2; exit 1; }
  psql_cmd() { docker compose exec -T db psql -U postgres -d smarthome -q -v ON_ERROR_STOP=1 -c "$1"; }
  psql_file() { docker compose exec -T db psql -U postgres -d smarthome -q -v ON_ERROR_STOP=1 < "$1"; }
  psql_scalar() { docker compose exec -T db psql -U postgres -d smarthome -tA -c "$1"; }
  echo "（未发现 psql 客户端，改用容器内的 psql）"
fi

start=$(date +%s)
psql_cmd "
BEGIN;
DO \$check\$
BEGIN
  IF to_regclass('public.deployment_guard') IS NOT NULL THEN
    IF EXISTS (SELECT FROM public.deployment_guard) THEN
      RAISE EXCEPTION 'Refusing reset: database belongs to an active deployment group';
    END IF;
  END IF;
  IF to_regclass('public.household') IS NOT NULL THEN
    IF EXISTS (SELECT FROM public.household WHERE id <> '00000000-0000-4000-8000-000000000001') THEN
      RAISE EXCEPTION 'Refusing reset: non-demo households exist';
    END IF;
  END IF;
END;
\$check\$;
DROP SCHEMA public CASCADE;
CREATE SCHEMA public;
COMMIT;"
# 按文件名顺序跑全部迁移：0001 建表、0002 加墙面挂件……每加一版只需往 sql/ 放文件。
for f in "$ROOT"/sql/0*.sql; do
  psql_file "$f"
done
psql_file "$ROOT/sql/seed.sql"
end=$(date +%s)

psql_scalar "SELECT 'items=' || count(*) FROM item;"
echo "重建完成：$((end - start)) 秒"
