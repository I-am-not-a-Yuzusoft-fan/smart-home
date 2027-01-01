#!/usr/bin/env bash
# switch-home.sh — smart-home 微型组（方案 2：Starter Tier 重发布式受控切换）
# 用法：
#   bash switch-home.sh status
#   bash switch-home.sh latest
#   bash switch-home.sh stable
#
# 安全说明：本脚本不含任何明文密钥或连接串。
# 运行前需存在受保护的凭据环境文件（默认 /home/antigravity/.smarthome-ops/env/group.env，权限 0600），
# 或由调用方通过环境变量注入 ADMIN_DATABASE_URL、APP_DATABASE_URL、SESSION_SECRET、HOUSEHOLD_REGISTRATION_CODE。

set -euo pipefail
umask 077

readonly OPS_DIR="${OPS_DIR:-/home/antigravity/.smarthome-ops}"
readonly ENV_FILE="${ENV_FILE:-$OPS_DIR/env/group.env}"
readonly LOCK_FILE="$OPS_DIR/.switch-home.lock"

readonly PROJECT="intricate-bee-t6t0w"
readonly PROJECT_NUMBER="306394988883"
readonly REGION="asia-east1"
readonly SERVICE="smart-home"
readonly SERVICE_URL="https://smart-home-306394988883.asia-east1.run.app"
readonly EXPECTED_DB="postgres"
readonly EXPECTED_GROUP="smart-home-306394988883"
readonly EXPECTED_EPOCH="smart-home-00008-glj"

readonly BLUE_SHA="c4bbacc690360667c5c9c75bd4665125fcb1793d"
readonly BLUE_DIR="$OPS_DIR/releases/release-blue-96"
readonly BLUE_SERVER_SHA256="f6a178f9a27da32bfa56e46fb4db398488296b6ba92a9fa58ec72d9db22f00d9"

readonly GREEN_SHA="2a19869667406ddf63bdae66ddcd1dc663448f73"
readonly GREEN_DIR="$OPS_DIR/releases/release-green-dot-v2"
readonly GREEN_SERVER_SHA256="284d7a5e76351af61d348153a3bfd0e1bbc4e30d7128a13181ce3d96d91d5f02"

readonly SWITCH_SQL="$OPS_DIR/scripts/switch_channel.sql"

# 全局临时文件路径，确保 EXIT/INT/TERM/HUP 退出时一定清除，不受函数 local 作用域影响。
TMP_ENV=""
cleanup() {
  if [[ -n "${TMP_ENV:-}" && -e "$TMP_ENV" ]]; then
    rm -f -- "$TMP_ENV"
  fi
  TMP_ENV=""
}
trap cleanup EXIT INT TERM HUP

die() { echo "ERROR: $*" >&2; exit 1; }

load_env() {
  if [[ -f "$ENV_FILE" ]]; then
    # shellcheck source=/dev/null
    source "$ENV_FILE"
  fi
  : "${ADMIN_DATABASE_URL:?缺少 ADMIN_DATABASE_URL（请配置 $ENV_FILE 或环境变量）}"
}

db_query_scalar() {
  psql -XAt -v ON_ERROR_STOP=1 "$ADMIN_DATABASE_URL" -c "$1"
}

verify_db_identity() {
  local cur_db cur_group
  cur_db=$(db_query_scalar "SELECT current_database();")
  [[ "$cur_db" == "$EXPECTED_DB" ]] || die "目标库名不匹配：期望 $EXPECTED_DB，实际 $cur_db"
  cur_group=$(db_query_scalar "SELECT group_id FROM public.deployment_guard WHERE singleton;")
  [[ "$cur_group" == "$EXPECTED_GROUP" ]] || die "组标识不匹配：期望 $EXPECTED_GROUP，实际 $cur_group"
}

print_status() {
  load_env
  verify_db_identity

  local rev traffic guard_row active_ch activation mod_at
  rev=$(gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" \
    --format='value(status.latestReadyRevisionName)' --quiet)
  traffic=$(gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" \
    --format='value(status.traffic[0].revisionName,status.traffic[0].percent)' --quiet)

  guard_row=$(db_query_scalar "SELECT active_channel || '|' || activation || '|' || modified_at FROM public.deployment_guard WHERE singleton;")
  IFS='|' read -r active_ch activation mod_at <<< "$guard_row"

  local busy in_flight expired running
  busy=$(db_query_scalar "SELECT count(*) FROM public.control_device WHERE lease_owner IS NOT NULL AND lease_until > clock_timestamp();")
  in_flight=$(db_query_scalar "SELECT count(*) FROM public.command_log WHERE completed_at IS NULL AND receipt_deadline > clock_timestamp();")
  expired=$(db_query_scalar "SELECT count(*) FROM public.command_log WHERE completed_at IS NULL AND receipt_deadline <= clock_timestamp();")
  running=$(db_query_scalar "SELECT count(*) FROM public.run WHERE status = 'running';")

  local readyz pubcfg
  readyz=$(curl -sS --max-time 10 "$SERVICE_URL/api/readyz" || echo '{"error":"unreachable"}')
  pubcfg=$(curl -sS --max-time 10 "$SERVICE_URL/api/public/config" || echo '{"error":"unreachable"}')

  local rev_json live_mijia live_agent live_wake live_git_sha
  rev_json=$(gcloud run revisions describe "$rev" --project="$PROJECT" --region="$REGION" --format='json(metadata.labels,spec.containers[0].env)' --quiet 2>/dev/null || echo '{}')
  live_mijia=$(printf '%s' "$rev_json" | jq -r '.spec.containers[0].env[]? | select(.name=="MIJIA_TRANSPORT") | .value' | head -n1)
  live_agent=$(printf '%s' "$rev_json" | jq -r '.spec.containers[0].env[]? | select(.name=="AGENT_ENABLED") | .value' | head -n1)
  live_wake=$(printf '%s' "$rev_json" | jq -r '[.spec.containers[0].env[]? | select(.name=="DOT_WAKE_SECRET")] | length > 0')
  live_git_sha=$(printf '%s' "$rev_json" | jq -r '.metadata.labels["git-sha"] // "unknown"')

  cat <<EOF
=== smart-home 微型组状态（只读）===
项目 / 区域 / 服务 : $PROJECT ($PROJECT_NUMBER) / $REGION / $SERVICE
主网址             : $SERVICE_URL
当前就绪修订 / 流量: $rev (traffic: $traffic, git-sha=$live_git_sha)
当前运行开关       : MIJIA_TRANSPORT=${live_mijia:-unset} AGENT_ENABLED=${live_agent:-unset} DOT_WAKE_SECRET_SET=$live_wake
数据库组 / 库名    : $EXPECTED_GROUP / $EXPECTED_DB
当前活动渠道       : $active_ch (activation=$activation, modified_at=$mod_at)
未完成动作检查     : busy_devices=$busy in_flight=$in_flight expired_unresolved=$expired running_scenes=$running
蓝版包 (#96)       : $BLUE_SHA (server sha256=${BLUE_SERVER_SHA256:0:12}...)
绿版包 (green-dot) : $GREEN_SHA (server sha256=${GREEN_SERVER_SHA256:0:12}...)
/api/readyz        : $readyz
/api/public/config : $pubcfg
EOF
}

switch_channel_sql() {
  local from="$1" to="$2"
  psql -X -v ON_ERROR_STOP=1 "$ADMIN_DATABASE_URL" \
    -v group_id="$EXPECTED_GROUP" -v target_db="$EXPECTED_DB" -v from="$from" -v to="$to" \
    -f "$SWITCH_SQL"
}

check_drain() {
  local busy in_flight expired running
  busy=$(db_query_scalar "SELECT count(*) FROM public.control_device WHERE lease_owner IS NOT NULL AND lease_until > clock_timestamp();")
  in_flight=$(db_query_scalar "SELECT count(*) FROM public.command_log WHERE completed_at IS NULL AND receipt_deadline > clock_timestamp();")
  expired=$(db_query_scalar "SELECT count(*) FROM public.command_log WHERE completed_at IS NULL AND receipt_deadline <= clock_timestamp();")
  running=$(db_query_scalar "SELECT count(*) FROM public.run WHERE status = 'running';")
  echo "排空检查: busy_devices=$busy in_flight=$in_flight expired_unresolved=$expired running_scenes=$running"
  if [[ "$busy" != "0" || "$in_flight" != "0" || "$expired" != "0" || "$running" != "0" ]]; then
    die "存在未排空的设备租约、在途/超期未结回执或运行中场景，已保持 paused 状态，请人工核查后再试"
  fi
}

verify_readyz() {
  local phase="$1" expected_active="$2" expected_channel="$3" expected_rev="$4"
  local readyz_json r_ready r_active r_ch r_build
  readyz_json=$(curl -sS --max-time 15 "$SERVICE_URL/api/readyz")
  echo "${phase} /api/readyz: $readyz_json"
  r_ready=$(printf '%s' "$readyz_json" | jq -r 'if .ready == null then "" else (.ready | tostring) end')
  r_active=$(printf '%s' "$readyz_json" | jq -r 'if .active == null then "" else (.active | tostring) end')
  r_ch=$(printf '%s' "$readyz_json" | jq -r '.channel // ""')
  r_build=$(printf '%s' "$readyz_json" | jq -r '.buildId // ""')
  if [[ "$r_ready" != "true" || "$r_active" != "$expected_active" || "$r_ch" != "$expected_channel" || "$r_build" != "$expected_rev" ]]; then
    die "${phase}校验失败：期望 ready=true active=$expected_active channel=$expected_channel buildId=$expected_rev，实际 ready=$r_ready active=$r_active channel=$r_ch buildId=$r_build"
  fi
}

do_switch() {
  local target="$1"
  local pkg_dir expected_sha256 agent_flag target_git_short expected_wake
  if [[ "$target" == "stable" ]]; then
    pkg_dir="$BLUE_DIR"
    expected_sha256="$BLUE_SERVER_SHA256"
    agent_flag="false"
    target_git_short="${BLUE_SHA:0:12}"
    expected_wake="false"
  elif [[ "$target" == "latest" ]]; then
    pkg_dir="$GREEN_DIR"
    expected_sha256="$GREEN_SERVER_SHA256"
    agent_flag="true"
    target_git_short="${GREEN_SHA:0:12}"
    expected_wake="true"
  else
    die "不支持的目标渠道：$target（仅允许 stable 或 latest）"
  fi

  load_env
  : "${APP_DATABASE_URL:?缺少 APP_DATABASE_URL}"
  : "${SESSION_SECRET:?缺少 SESSION_SECRET}"
  : "${HOUSEHOLD_REGISTRATION_CODE:?缺少 HOUSEHOLD_REGISTRATION_CODE}"
  if [[ "$target" == "latest" ]]; then
    [[ "${DOT_WAKE_SECRET:-}" =~ ^[0-9a-f]{64}$ ]] || die "部署绿版缺少合法的 64 位小写十六进制 DOT_WAKE_SECRET"
  fi
  verify_db_identity

  # 校验本地发布包完整性（防篡改、防错包）
  [[ -x "$pkg_dir/server" ]] || die "找不到可执行发布包：$pkg_dir/server"
  local actual_sha256
  actual_sha256=$(sha256sum "$pkg_dir/server" | awk '{print $1}')
  [[ "$actual_sha256" == "$expected_sha256" ]] || die "发布包 SHA-256 校验失败：期望 $expected_sha256，实际 $actual_sha256"

  local cur_ch readyz_json live_ch live_active live_ready live_build live_rev
  local rev_json live_mijia live_agent live_wake live_git_sha
  cur_ch=$(db_query_scalar "SELECT active_channel FROM public.deployment_guard WHERE singleton;")
  live_rev=$(gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" \
    --format='value(status.latestReadyRevisionName)' --quiet)
  readyz_json=$(curl -sS --max-time 10 "$SERVICE_URL/api/readyz" || echo '{}')
  live_ready=$(printf '%s' "$readyz_json" | jq -r 'if .ready == null then "" else (.ready | tostring) end')
  live_ch=$(printf '%s' "$readyz_json" | jq -r '.channel // ""')
  live_active=$(printf '%s' "$readyz_json" | jq -r 'if .active == null then "" else (.active | tostring) end')
  live_build=$(printf '%s' "$readyz_json" | jq -r '.buildId // ""')
  rev_json=$(gcloud run revisions describe "$live_rev" --project="$PROJECT" --region="$REGION" --format='json(metadata.labels,spec.containers[0].env)' --quiet 2>/dev/null || echo '{}')
  live_mijia=$(printf '%s' "$rev_json" | jq -r '.spec.containers[0].env[]? | select(.name=="MIJIA_TRANSPORT") | .value' | head -n1)
  live_agent=$(printf '%s' "$rev_json" | jq -r '.spec.containers[0].env[]? | select(.name=="AGENT_ENABLED") | .value' | head -n1)
  live_wake=$(printf '%s' "$rev_json" | jq -r '[.spec.containers[0].env[]? | select(.name=="DOT_WAKE_SECRET")] | length > 0')
  live_git_sha=$(printf '%s' "$rev_json" | jq -r '.metadata.labels["git-sha"] // ""')

  if [[ "${FORCE_REDEPLOY:-0}" != "1" \
    && "$cur_ch" == "$target" \
    && "$live_ready" == "true" \
    && "$live_ch" == "$target" \
    && "$live_active" == "true" \
    && -n "$live_rev" && "$live_build" == "$live_rev" \
    && "$live_git_sha" == "$target_git_short" \
    && "$live_mijia" == "cloud" \
    && "$live_agent" == "$agent_flag" \
    && "$live_wake" == "$expected_wake" ]]; then
    echo "目标渠道 [$target]（修订 $live_rev，git-sha=$live_git_sha，MIJIA_TRANSPORT=cloud）已处于活动状态且配置一致，无需重复切换。"
    exit 0
  fi

  echo "注意：切换渠道将导致本组服务短暂停用，且旧确认卡失效。切换后请刷新浏览器页面。"
  if [[ "$target" == "stable" ]]; then
    echo "提示：切回稳定版（stable）将停止 Agent 工具与学习，再次切回 latest 时需个人重新启用；米家云控保持开启。"
  fi

  # 1. 进入 paused（若已在 paused 则跳过此步直接检查排空）
  if [[ "$cur_ch" != "paused" ]]; then
    echo "-> 步骤 1/4：将数据库渠道从 $cur_ch 切至 paused..."
    switch_channel_sql "$cur_ch" "paused"
  else
    echo "-> 步骤 1/4：数据库已处于 paused 状态，继续核查排空..."
  fi

  # 2. 排空检查
  echo "-> 步骤 2/4：核查租约、未结回执与运行中场景..."
  check_drain

  # 3. 以干净发布包重新发布到 Starter Tier Cloud Run（不使用被组织策略拒绝的 update-traffic）
  echo "-> 步骤 3/4：重新发布目标干净包 [$target]（git-sha=$target_git_short，MIJIA_TRANSPORT=cloud）..."
  mkdir -p "$OPS_DIR/env"
  TMP_ENV=$(mktemp "$OPS_DIR/env/.switch-env.XXXXXX.yaml")
  cat > "$TMP_ENV" <<EOF
DATABASE_URL: "$APP_DATABASE_URL"
SESSION_SECRET: "$SESSION_SECRET"
HOUSEHOLD_REGISTRATION_CODE: "$HOUSEHOLD_REGISTRATION_CODE"
MICRO_GROUP: "$EXPECTED_GROUP"
DEPLOY_EPOCH: "$EXPECTED_EPOCH"
RELEASE_CHANNEL: "$target"
AGENT_ENABLED: "$agent_flag"
DEMO_MODE: "false"
AUTO_SEED: "false"
AUTO_MIGRATE: "false"
MIGRATE_ONLY: "false"
COOKIE_SECURE: "true"
MIJIA_TRANSPORT: "cloud"
STATIC_DIR: "public"
SQL_DIR: "sql"
DB_MAX_CONNS: "10"
COMMAND_TIMEOUT: "10s"
EOF
  # 仅绿版注入独立的 DOT_WAKE_SECRET；蓝版绝不注入该密钥。
  if [[ "$target" == "latest" ]]; then
    printf 'DOT_WAKE_SECRET: "%s"\n' "$DOT_WAKE_SECRET" >> "$TMP_ENV"
  fi
  chmod 0600 "$TMP_ENV"

  CLOUDSDK_CORE_INTERACTIVE_UX_STYLE=OFF gcloud alpha run deploy "$SERVICE" \
    --project="$PROJECT" \
    --billing-project="$PROJECT" \
    --region="$REGION" \
    --source "$pkg_dir" \
    --no-build \
    --base-image=osonly24 \
    --run-upload \
    --allow-unauthenticated \
    --cpu=1 \
    --memory=512Mi \
    --concurrency=40 \
    --timeout=900s \
    --max=1 \
    --no-cpu-boost \
    --env-vars-file="$TMP_ENV" \
    --labels="managed-by=antigravity,channel=$target,git-sha=$target_git_short" \
    --quiet

  # 部署命令返回后立即删除临时环境变量文件，不等到进程退出。
  cleanup

  local new_rev traffic_rev traffic_pct
  new_rev=$(gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" \
    --format='value(status.latestReadyRevisionName)' --quiet)
  [[ -n "$new_rev" ]] || die "未能获取新发布修订名，已保持 paused 状态"
  traffic_rev=$(gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" \
    --format='value(status.traffic[0].revisionName)' --quiet)
  traffic_pct=$(gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" \
    --format='value(status.traffic[0].percent)' --quiet)
  if [[ "$traffic_rev" != "$new_rev" || "$traffic_pct" != "100" ]]; then
    die "实际流量未 100% 指向新修订（期望 $new_rev 100%，实际 $traffic_rev ${traffic_pct}%），已保持 paused 状态"
  fi

  # 校验主域名 buildId / channel / ready=true / active=false
  sleep 3
  verify_readyz "预检" "false" "$target" "$new_rev"

  # 4. 激活目标渠道并严格复核主域名修订、渠道、就绪态、激活态及数据库状态
  echo "-> 步骤 4/4：激活目标渠道 paused -> $target..."
  switch_channel_sql "paused" "$target"
  sleep 2
  verify_readyz "激活后" "true" "$target" "$new_rev"

  local final_ch final_traffic_rev final_traffic_pct
  final_ch=$(db_query_scalar "SELECT active_channel FROM public.deployment_guard WHERE singleton;")
  final_traffic_rev=$(gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" \
    --format='value(status.traffic[0].revisionName)' --quiet)
  final_traffic_pct=$(gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" \
    --format='value(status.traffic[0].percent)' --quiet)
  if [[ "$final_ch" != "$target" || "$final_traffic_rev" != "$new_rev" || "$final_traffic_pct" != "100" ]]; then
    die "激活后终检不一致（db=$final_ch traffic=$final_traffic_rev ${final_traffic_pct}% 期望 $target/$new_rev 100%），请立即执行 bash switch-home.sh status 核查"
  fi

  echo "切换完成：当前活动渠道=$target，修订=$new_rev（100%）。请提醒家庭成员刷新页面。"
}

main() {
  local cmd="${1:-}"
  case "$cmd" in
    status)
      print_status
      ;;
    latest|stable)
      exec 9>"$LOCK_FILE"
      flock -n 9 || die "已有另一个切换任务正在执行，请稍后再试"
      do_switch "$cmd"
      ;;
    *)
      echo "用法: bash $0 {status|latest|stable}" >&2
      exit 2
      ;;
  esac
}

main "$@"
