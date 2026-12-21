# 智能家居系统（Smart Home）

> 2026 软件工程课程设计项目：集 **2D 建筑制图级平面图建模 + 3D 同源实时视图 + 设备控制与场景编排 + 智能管家/习惯挖掘 + 真实 HomeKit/米家硬件双协议** 于一体的前后端分离 Web 系统。

---

## 核心特性

1. **建筑级 2D 平面图编辑器 & 房间闭环推导（F1 / F3）**
   - 基于 Konva 实现网格/端点吸附、直角/弧墙绘制（半圆阳台）、斜接端面与 GB/T 50001—2017 尺寸标注、底图上传与两点定标、分层碰撞避让、撤销/重做（服务端乐观锁版本号）与导出 PNG。
   - 服务端通过半边结构自动从闭合墙体推导房间轮廓与面积，支持房间命名、家具/设备挂墙/吸顶与中心坐标落库，以及 JSON / UTF-8 BOM CSV 原子导入导出。
2. **元数据驱动的家具/设备类型库与实时控制（F2 / F4）**
   - 预置 6 大类 24 项家具与设备模板（含米家台灯与 HomeKit 台灯），前端控制面板与设备库由 `item_type.capabilities` 元数据自动生成，新增设备类型无需修改前端代码。
   - **单一写入点**架构：控制层落库（`capability_state` + `state_history` + `command_log`）并经 WebSocket（`/ws/state`）推送给平面图、设备列表、控制面板三处视图，保证状态一致与毫秒级同步；命令失败或超时时提供前端一键「重试」（生成新 `requestId`）。
3. **动态温控与可编排一键场景（F5）**
   - 预置回家、离家、睡眠、夜起、补眠 5 套场景，支持在界面现场新建/修改步骤树（`action` / `delay` / `choose` 嵌套分支）。
   - 按季节、室内外温湿度自动计算目标温度，带 **1℃ 滞回防抖**、60 秒最小切换间隔与中文调节依据说明；手动调节后自动进入 30 分钟让位期（环境突变可提前解除）。
4. **3D 同源只读三维视图**
   - 基于 Three.js / React Three Fiber 与 Konva 共享同一份平面图与 `liveState` 数据源，支持双视图一键切换、CC0 PBR 贴图与低模 GLB 家具资产、灯光/窗帘/空调实时状态联动与智能避墙渲染。
5. **DeepSeek 智能管家、多轮指代与习惯挖掘（E3 / E4）**
   - 支持自然语言多指令解析与指代消解（`__IT__` / `__THIS_ROOM__`），外部大模型不可用时自动降级本地关键词解析；危险操作强制二次确认。
   - 基于真实 `command_log` 按 2 小时时间桶挖掘高频操作习惯并生成可解释建议；搭配三套可切换主题（`studio` / `sakura-glass` / `ark-hud`）与可交互看板娘。
6. **多角色权限、免登录挂墙大屏与真实硬件双协议**
   - 区分家庭管理员（`admin`）、家庭成员（`member`）与免登录只读访客大屏（`/wall`）。
   - 支持 **HomeKit HAP（`homekit-lan`）** 局域网配对与加密控制（含单播 mDNS 代理）；支持 **米家局域网 miIO UDP `54321`（`mijia-lan`）** 加密控制与**应用内米家扫码登录**获取设备列表与单设备 token。

---

## 系统五层架构与技术栈

系统严格遵循课程设计五层逻辑分层，核心业务规则（`backend/policy`）保持纯函数无副作用，并由 `backend/api/` 承担跨进程 HTTP / WebSocket 网关边界：

| 层次 | 目录 | 技术栈 | 核心职责 |
| --- | --- | --- | --- |
| 展示层 | `frontend/src/` + `backend/api/`（HTTP/WS 边界） | React 19 + TypeScript 6 + Vite 8 + Konva + R3F / Go 1.27 + chi + oapi-codegen | 2D/3D 视图、元数据动态表单、看板娘与主题层；鉴权、契约路由、WebSocket 广播与米家扫码 HTTP 入口 |
| 策略层 | `backend/policy/` | Go（纯函数）+ 独立外发文本的 `llm_client.go` | 季节舒适度与滞回策略、30 分钟让位、自然语言意图校验、习惯挖掘 |
| 控制层 | `backend/control/` | Go（单写入点调度） | 幂等/范围校验、命令超时与统一落库广播、半边房间推导、场景树执行 |
| 设备层 | `backend/device/` | Go 接口与驱动插件（`simulator` / `homekit-lan` / `mijia-lan`） | 模拟器（可调延时/失败率）、HomeKit HAP 客户端、miIO UDP 54321 & 扫码客户端 |
| 数据层 | `backend/store/` + `sql/` | PostgreSQL 17 + sqlc + 增量迁移 `sql/0001`–`0010` | 事务持久化、历史留存清理、完整与空白两套演示数据集 |

---

## 快速开始

### 1. 环境依赖

- Docker（含 Docker Compose，用于运行 PostgreSQL 17）
- Go `1.27+`
- Node.js `20+` 与 `npm`
- 可选：`psql`（未安装时脚本会自动通过 `docker compose exec` 调用容器内 `psql`）

### 2. 一键启动

```bash
./start.sh
```

说明：
- 首次启动空库时，`start.sh` 会自动执行 `sql/0*.sql` 全量增量迁移与 `sql/seed.sql` 写入完整 6 房间演示数据；
- 若已存在旧版本本地数据库且缺少新迁移表，启动脚本不会自动清空本地户型，而是会给出明确升级提示；
- 若根目录存在 `.env`（已被 `.gitignore` 忽略），会自动加载其中的环境变量（如 `LLM_API_KEY`）。

启动成功后访问：
- **前端工作台**：`http://localhost:5173`
- **免登录挂墙只读大屏**：`http://localhost:5173/wall`
- **后端健康检查**：`http://localhost:8081/api/healthz`
- **PostgreSQL 数据库**：`127.0.0.1:5433`（用户 `postgres`，口令 `spike`，库名 `smarthome`）

### 3. 演示账号

| 用户名 | 口令 | 角色 | 说明 |
| --- | --- | --- | --- |
| `zhang` | `demo1234` | `admin`（家庭管理员） | 全部权限（建图、类型管理、设备接入、场景编排与控制） |
| `li` | `demo1234` | `member`（家庭成员） | 日常查看、设备控制、执行场景、使用智能管家 |
| 免登录 | — | 访客只读屏 | 直接打开 `/wall` 仅可查看家庭概览与设备状态 |

### 4. 双演示数据集重置

项目内置两套一键数据库重置脚本（均保留可随时 10 秒恢复）：

```bash
# 恢复完整 6 房间 + 24 模板 + 5 场景演示数据（日常演示默认）
bash scripts/reset.sh

# 重置为空白户型演示环境（保留 2 个账号与 24 项类型模板，清空墙体/房间/物品/场景）
bash scripts/reset-empty.sh
```

---

## 可选配置与真机硬件接入

- **外部 LLM 智能管家（可选）**：在根目录 `.env` 配置以下变量即可启用（不配置时自动降级为本地关键词解析，核心控制不受影响）：

  ```env
  LLM_BASE_URL=https://api.deepseek.com
  LLM_API_KEY=你的密钥
  LLM_MODEL=deepseek-chat
  ```

- **真实硬件本地凭据（均已 `.gitignore`，不入库/不进日志）**：
  - **HomeKit 台灯**：管理员在右侧「设备接入」输入设备 IP 与一次性 8 位设置码完成配对，配对密钥保存在 `.cache/homekit-pairings/`。
  - **米家台灯**：管理员在右侧「设备接入 → 米家扫码导入」用手机米家 App 扫码选定台灯后，后端仅将选中设备的 32 位 miIO token 写入 `.cache/mijia-credentials.json`（`0600` 权限），日常开关与调光全走纯局域网 UDP `54321`。
  - 如需纯离线测试 `mijia-lan` 进程内替身，可设置 `MIJIA_TRANSPORT=test`。

---

## 测试与校验

```bash
# 后端全量单测与集成测试（需数据库容器运行）
cd backend && TEST_DATABASE_URL="postgres://postgres:spike@127.0.0.1:5433/smarthome?sslmode=disable" go vet ./... && TEST_DATABASE_URL="postgres://postgres:spike@127.0.0.1:5433/smarthome?sslmode=disable" go test ./...

# 前端单元测试、类型检查与生产构建
cd frontend && npm test && npm run build

# 交付文档一致性与断链自检
python3 scripts/check-docs.py
```

---

## 仓库目录与交付文档索引

- `backend/` — Go 接口层、策略层、控制层、设备插件（含 HomeKit/米家）与数据层
- `frontend/` — React + TypeScript + Konva 2D + React Three Fiber 3D 前端应用
- `sql/` — 增量迁移脚本（`0001`–`0010`）、`sqlc` 查询与完整演示种子 `seed.sql`
- `scripts/` — 数据重置脚本（`reset.sh` / `reset-empty.sh`）、图表生成与文档自检脚本
- `openapi.yaml` — 前后端共享的 OpenAPI 接口契约
- `docs/` — 全部课程设计交付文档与过程研究笔记，导航见 [docs/README.md](docs/README.md)：
  - [01-可行性报告](docs/deliverables/01-可行性报告.md)
  - [02-需求规格说明书](docs/deliverables/02-需求规格说明书.md)
  - [03-概要设计说明书](docs/deliverables/03-概要设计说明书.md)
  - [04-详细设计说明书](docs/deliverables/04-详细设计说明书.md)
- `THIRD_PARTY.md` — 开源字体/图标/3D/贴图与依赖署名清单

## 夜乃樱 Live2D 管家

角色资源与 Live2D Cubism Core 运行时均不随公开仓库分发（已加入 `.gitignore`）。将已授权的 `live2dcubismcore.min.js` 及夜乃樱角色包 `live2d/` 下的全部内容复制到本机 `frontend/public/yoruno/`，确认 `frontend/public/yoruno/model.model3.json` 存在；生产部署请在复制后重新构建。

在顶栏「外观皮肤与看板娘设置」中打开看板娘，选择 Live2D。拖动角色可临时调整位置，单击打开原有管家面板。默认保留立绘，WebGL 或模型加载失败时也显示立绘。无需启动桌宠、安装 .NET 或填写模型 URL。

角色只读取管家结果及实时家居事件。门磁打开、温度上升至 35 ℃、湿度上升至 80% 时会提醒。设备若上报布尔型 `smoke`、`water_leak`、`online` 增量，也能触发相应提醒。演示设备未提供这三种上报。首次快照不触发提醒。控制仍经原有 Go 策略、白名单和确认流程。
