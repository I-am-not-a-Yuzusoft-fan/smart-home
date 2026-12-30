# Smart Home 云端部署交付物与运维说明（Starter Tier 方案 2）

本目录保存 `smart-home` 微型家庭组云端部署的**无秘密运维交付物**（脚本、包摘要与脱敏发布记录）。  
**严禁**将真实凭据（`group.env`）、数据库加密备份（`*.dump.enc`）、备份密钥（`*.key`）或编译二进制（`server`）提交到本分支。

---

## 1. 部署基线与环境信息（脱敏）

| 项目 | 值 |
| --- | --- |
| 访问主网址 | https://smart-home-306394988883.asia-east1.run.app |
| GCP 项目 / 编号 / 区域 | `intricate-bee-t6t0w`（`306394988883`）/ `asia-east1` |
| Cloud Run 服务 / 上限 | `smart-home` / `1 vCPU, 512 MiB, concurrency=40, timeout=900s, max=1` |
| 数据库拓扑 | Supabase PostgreSQL 17.12（`aws-0-ap-northeast-1.pooler.supabase.com:5432`，Session Pooler，TLS `sslmode=require`，Data API 已关闭） |
| 数据库运行角色隔离 | 迁移/切渠使用 `postgres`；Cloud Run 业务修订仅使用低权限 `homes_app`（无 DDL、无 `deployment_guard.active_channel` 写权）；`anon` / `authenticated` / `PUBLIC` 对 `public` 表均为 0 权限 |
| 组标识 / 配置代次 | `MICRO_GROUP=smart-home-306394988883` / `DEPLOY_EPOCH=smart-home-00008-glj` |
| 架构模式 | **Starter Tier 重发布式受控渠道切换**（受组织策略 `custom.disallowCloudRunTrafficSplitting` 限制，不使用 `update-traffic --to-revisions` 固定修订流量切分） |

---

## 2. 固定发布基线与校验清单

详见同目录 [`MANIFEST.sha256`](./MANIFEST.sha256)。两个业务二进制均使用 `go1.27.0` 静态编译（`CGO_ENABLED=0 GOOS=linux GOARCH=amd64`），发布包内仅含 `Procfile`、`server`、`public/` 与 `sql/0*.sql`（不含 `seed.sql`、`.env` 或任何缓存/凭据）。

| 版本 | 渠道 | 固定提交 SHA | `server` SHA-256 |
| --- | --- | --- | --- |
| 蓝版 `#96`（默认稳定版 / 回滚基线） | `stable` (`AGENT_ENABLED=false`) | `7f7d0ccbb33b766ea3b131bedba6e37740e6b37e` | `9620aa3911fc79a1b89a2dfbe158b83ae1e57651d094672eab7b69d9f05a78e4` |
| 绿版 `#97`（实验最新版） | `latest` (`AGENT_ENABLED=true`) | `f437524bd109b51b06e5d60e8d3ca5ce1ba176ef` | `087ded8922848adae5201205c134d4d718610c95ab37036ff6ecb7fdcd679e71` |
| 维护修订（503 维护页） | 维护态（无数据库凭据） | — | `d3a012758ee95ce8eeab262b2c59fa7259817411158a6030bc578fffb706d5b4` |

- **当前线上默认版本**：蓝版 `#96`（`smart-home-00010-2x4`，`active_channel=stable`，`activation=3`，`DEMO_MODE=false`，`MIJIA_TRANSPORT=disabled`）。
- **数据库迁移台账**：已完成 `#96`（22 份）→ `#97`（补入 `0019_agent.sql`，共 23 份）串行迁移，`physical_binding_quarantine=0`。

---

## 3. 日常查看、切换与回退命令

前提：受控运维环境已安装 `gcloud`、`psql` 17、`jq`，并准备好权限 `0600` 的外部环境文件（参照 [`group.env.example`](./group.env.example)）与通过 `MANIFEST.sha256` 校验的本地发布包。

```bash
# 1. 只读查看当前活动渠道、修订、流量、就绪态与未完成动作
bash ops/cloud-deploy/switch-home.sh status

# 2. 切至绿版 #97（实验最新版；Agent 需个人另行逐项授权）
bash ops/cloud-deploy/switch-home.sh latest

# 3. 切回 / 回滚至蓝版 #96（默认稳定版；停止 Agent 工具与学习）
bash ops/cloud-deploy/switch-home.sh stable
```

### 切换与失败恢复要点
- `switch-home.sh` 使用 `flock` 互斥，切换前会校验库名、组标识和本地 `server` 的 SHA-256。
- 严格遵循 `当前渠道 → paused` → 排空核查（`busy_devices / in_flight / expired_unresolved / running_scenes` 均为 0）→ 重新发布目标干净包 → 校验主域名 `/api/readyz` 返回 `ready=true / active=false / channel 与 buildId 匹配` → `paused → 目标渠道` → 复核 `active=true`。
- 切换期间本组服务会短暂停用，旧确认卡失效，切换后请刷新页面。
- 若切换失败，脚本保持数据库 `paused` 状态不激活；查明原因后运行 `bash ops/cloud-deploy/switch-home.sh stable` 重发 `#96` 恢复，**严禁回切旧版 `#95`**。
