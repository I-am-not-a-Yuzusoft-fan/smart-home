# Smart Home 云端部署交付物与运维说明（Starter Tier 方案 2）

本目录保存 `smart-home` 微型家庭组云端部署的**无秘密运维交付物**（脚本、包摘要与脱敏发布记录）。  
**严禁**将真实凭据（`group.env`）、`DOT_WAKE_SECRET`、数据库加密备份（`*.dump.enc`）、备份密钥（`*.key`）或编译二进制（`server`）提交到本分支。

---

## 1. 部署基线与环境信息（脱敏）

| 项目 | 值 |
| --- | --- |
| 访问主网址 | https://smart-home-306394988883.asia-east1.run.app |
| GCP 项目 / 编号 / 区域 | `intricate-bee-t6t0w`（`306394988883`）/ `asia-east1` |
| Cloud Run 服务 / 上限 | `smart-home` / `1 vCPU, 512 MiB, concurrency=40, timeout=900s, max=1` |
| 数据库拓扑 | Supabase PostgreSQL 17.12（`aws-0-ap-northeast-1.pooler.supabase.com:5432`，Session Pooler，TLS `sslmode=require`，Data API 已关闭） |
| 数据库运行角色隔离 | 迁移/切渠/Vault/Cron 运维使用 `postgres`；Cloud Run 业务修订仅使用低权限 `homes_app`（无 DDL、无 `deployment_guard.active_channel` 写权、无 `vault.decrypted_secrets` 读权、无 `cron.job` 写权）；`anon` / `authenticated` / `PUBLIC` 对 `public` 表均为 0 权限 |
| 组标识 / 配置代次 | `MICRO_GROUP=smart-home-306394988883` / `DEPLOY_EPOCH=smart-home-00008-glj` |
| 米家云端真机控制 | **蓝绿两版均显式开启 `MIJIA_TRANSPORT=cloud`**（独立于 `AGENT_ENABLED`，切版、冷启动、回滚均保持开启） |
| Dot 无人值守唤醒 | 已在 Supabase 启用 `pg_cron` 1.6.4、`pg_net` 0.20.4、`pgcrypto` 1.3、`supabase_vault` 0.3.2，安装定时任务 `smart-home-dot-wake-v1`（每分钟检查，仅 `active_channel='latest'` 且有到期任务时发送 HMAC-SHA256 签名唤醒）；独立 32 字节密钥 `DOT_WAKE_SECRET` **仅注入绿版**，蓝版绝不注入 |
| 架构模式 | **Starter Tier 重发布式受控渠道切换**（受组织策略 `custom.disallowCloudRunTrafficSplitting` 限制，不使用 `update-traffic --to-revisions` 固定修订流量切分） |

---

## 2. 固定发布基线与校验清单

详见同目录 [`MANIFEST.sha256`](./MANIFEST.sha256)。业务二进制均使用 `go1.27.0` 静态编译（`CGO_ENABLED=0 GOOS=linux GOARCH=amd64`），发布包内仅含 `Procfile`、`server`、`public/` 与 `sql/0*.sql`（不含 `seed.sql`、`.env` 或任何缓存/凭据）。

| 版本 | 渠道与关键开关 | 固定提交 SHA | `server` SHA-256 | 实测修订 |
| --- | --- | --- | --- | --- |
| 蓝版 `#96`（稳定版 / 回滚基线） | `stable` (`AGENT_ENABLED=false`, `MIJIA_TRANSPORT=cloud`, 无 `DOT_WAKE_SECRET`) | `c4bbacc690360667c5c9c75bd4665125fcb1793d` | `f6a178f9a27da32bfa56e46fb4db398488296b6ba92a9fa58ec72d9db22f00d9` | `smart-home-00018-tfg`（历史：`smart-home-00015-2jl`） |
| 新绿版 `feature/green-agent-dot` v2（当前线上实验最新版） | `latest` (`AGENT_ENABLED=true`, `MIJIA_TRANSPORT=cloud`, 含 `DOT_WAKE_SECRET`) | `2a19869667406ddf63bdae66ddcd1dc663448f73` | `284d7a5e76351af61d348153a3bfd0e1bbc4e30d7128a13181ce3d96d91d5f02` | `smart-home-00019-nbj`（首次验证：`smart-home-00017-qqk`） |
| 旧绿版 `feature/green-agent-dot` v1（历史参考包，保留排障） | `latest` | `06a957cde9999b725714d014947b094b2a127334` | `e79a5977e781661ad80e6db84dbda0f46b072aa954e71a8d644fadc73f2a4f26` | `smart-home-00016-46w` / `smart-home-00014-nxn` |
| 旧绿版 `#97`（历史参考包，保留排障） | `latest` | `7c02cf6ecf211effa8a21c47b4cbfbeb51c15e36` | `9dc6932b1363c236311f0dce9ce43730cda6c3fe4000ebc2a27ed4b525983155` | `smart-home-00013-pb7` |
| 维护修订（503 维护页） | 维护态（无数据库凭据） | — | `d3a012758ee95ce8eeab262b2c59fa7259817411158a6030bc578fffb706d5b4` | `smart-home-00009-9bw` |

- **当前线上活动版本**：新绿版 `feature/green-agent-dot` v2（`smart-home-00019-nbj`，`git-sha=2a1986966740`，`active_channel=latest`，`activation=21`，`DEMO_MODE=false`，`AGENT_ENABLED=true`，`MIJIA_TRANSPORT=cloud`，`DOT_WAKE_SECRET_SET=true`）；已完成蓝版 `#96`（`smart-home-00018-tfg`）受控回滚演练后切回绿版。
- **数据库迁移台账**：沿用现有全部 **25 份**迁移（含 `0019_agent.sql`、`0024_room_boundaries.sql`、`0025_mijia_identity.sql`，全部 25 份校验值与仓库 SQL 一致），`homes_app` 权限隔离保持不变。

---

## 3. 日常查看、切换与回退命令

前提：受控运维环境已安装 `gcloud`、`psql` 17、`jq`，并准备好权限 `0600` 的外部环境文件（参照 [`group.env.example`](./group.env.example)）与通过 `MANIFEST.sha256` 校验的本地发布包。

```bash
# 1. 只读查看当前活动渠道、修订、流量、运行开关（MIJIA_TRANSPORT / AGENT_ENABLED / DOT_WAKE_SECRET_SET）、就绪态与未完成动作
bash ops/cloud-deploy/switch-home.sh status

# 2. 切至新版绿版 feature/green-agent-dot（AGENT_ENABLED=true, MIJIA_TRANSPORT=cloud, 注入 DOT_WAKE_SECRET）
bash ops/cloud-deploy/switch-home.sh latest

# 3. 切回 / 回滚至蓝版 #96（AGENT_ENABLED=false, MIJIA_TRANSPORT=cloud, 不注入 DOT_WAKE_SECRET）
bash ops/cloud-deploy/switch-home.sh stable

# 同渠道强制重发布（例如仅需强制刷新修订时）
FORCE_REDEPLOY=1 bash ops/cloud-deploy/switch-home.sh latest
```

### 切换与安全保障要点
- `switch-home.sh` 使用 `flock` 互斥，切换前会校验库名、组标识、本地 `server` SHA-256 及（绿版）64 位十六进制 `DOT_WAKE_SECRET`。
- **同渠道跳过保护**：脚本同时核对当前修订的 `git-sha` 标签、`MIJIA_TRANSPORT=cloud`、`AGENT_ENABLED` 和 `DOT_WAKE_SECRET` 注入状态；若任一项不符（例如旧版或 `disabled`）不会错误跳过，自动执行完整受控重发布。
- 严格遵循 `当前渠道 → paused` → 排空核查（`busy_devices / in_flight / expired_unresolved / running_scenes` 均为 0）→ 重新发布目标干净包 → 立即清理临时环境变量文件 → 校验 100% 流量与 `/api/readyz`（`ready=true, active=false, channel/buildId` 匹配）→ `paused → 目标渠道` → 复核 `active=true`。
- 若切换失败，脚本保持数据库 `paused` 状态不激活；查明原因后运行 `bash ops/cloud-deploy/switch-home.sh stable` 恢复已验证的蓝版 `#96`，**严禁回切旧版 `#95`**。
