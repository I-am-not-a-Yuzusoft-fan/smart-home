# 11 二次元看板娘、DeepSeek LLM 与 E3/E4 智能管家融合调研

> 调研日期：2026-11-28  
> 调研目标：将 **Phase B（二次元多皮肤与看板娘）** 与课程选做项 **E3（自然语言控制 `FR-8.1~8.6`）**、**E4（智能管家 `FR-9.1~9.5`）** 深度融合，明确基于 DeepSeek API 的分层架构、隐私合规红线、降级链路、本地 `sakura` 角色包接入与 Live2D 扩展接口。  
> 信息来源：全部对照一手来源——`docs/deliverables/02-需求规格说明书.md`（SRS v1.2）、`docs/deliverables/03-概要设计说明书.md`、`sql/0001_init.sql`、本地角色包 `/Users/jacklin/Developer/IdeaProjects/Galgame support/sakura/character.json`、DeepSeek 官方 API 文档（`api-docs.deepseek.com`）及 Live2D Web 生态文档。

---

## 1 课程 SRS 对 E3 / E4 的硬性约束（一手核查）

### 1.1 E3 自然语言控制（`FR-8.1`–`FR-8.6`，来源：`02-需求规格说明书.md` §3.8 / §4.5–4.6）

| 编号 | 要求 | 验收与边界 |
| --- | --- | --- |
| `FR-8.1` | 自然语言文本解析并执行为设备命令（如「把客厅空调调到 26 度」） | 10 条典型口语实测成功率 |
| `FR-8.2` | 解析为四元组 `{room, device, action, params}` 并回显给用户确认 | 可查看解析结果卡片 |
| `FR-8.3` | **强制降级路径**：外部 LLM 不可用时退化为本地关键词规则匹配，不阻塞控制 | 断网/无 Key 重试同句仍可用 |
| `FR-8.4` | **白名单校验**：仅允许操作已定义的设备与能力 | 未定义设备名必须拒绝 |
| `FR-8.5` | **高危操作二次确认（≥ 3 类）**：① 参数越界（如空调 `<16` 或 `>30℃`）；② 批量影响 `≥ 3` 台设备；③ 删除/覆盖类操作 | 三类全部弹出确认交互 |
| `FR-8.6` | **歧义反问**：如说「开灯」而存在多盏灯时，必须反问澄清，禁止擅自替用户选 | 列出候选设备/房间供点击 |
| **隐私红线（§4.5–4.6）** | **外部 LLM 仅接收单句用户输入文本**，禁止把户型图坐标、完整设备清单、历史操作记录发给第三方 API | 必须由本地策略层做设备映射与校验 |
| **生成标识** | 所有 AI 生成解析与建议需标注「由程序生成」，执行前需确认 | UI 卡片显式徽章标识 |

### 1.2 E4 智能管家（`FR-9.1`–`FR-9.5`，来源：`02-需求规格说明书.md` §1.3.2 / §3.9）

| 编号 | 要求 | 验收与边界 |
| --- | --- | --- |
| `FR-9.1` | 连续多轮对话，至少保持 **≥ 5 轮**上下文 | 刷新/中断后恢复或明确告知“不记得之前的内容” |
| `FR-9.2` | 理解简化指令与指代，至少覆盖 **「它」** 和 **「这个房间」**（如「打开客厅的灯」→「把它调暗」） | 本地会话状态追踪 `lastRoom` / `lastItemId` |
| `FR-9.3` | 从 `command_log` 挖掘高频时段与动作习惯，主动给出 **≥ 3 条**可解释建议 | `< 20` 条日志时明确提示「数据不足」；被忽略的建议持久化记录、不再重复推送 |
| `FR-9.4` | 每条建议与自动决策提供 **模板生成的「为什么这么做」解释**（§1.3.2 明确要求**模板生成，不让 LLM 自由发挥**） | 杜绝模型幻觉编造依据 |
| `FR-9.5` | 解释必须锚定真实 `command_log` 与环境读数，严禁编造事实 | 抽查 3 条解释与真实日志一致 |

---

## 2 DeepSeek API 一手技术核验（`api-docs.deepseek.com`）

1. **协议与模型**：DeepSeek 提供完全兼容 OpenAI Chat Completions 规范的端点 `https://api.deepseek.com/chat/completions`，推荐使用 **`deepseek-chat`**（响应快、成本极低，适合指令解析与角色对话）。Go 后端无需引入重型 SDK，直接使用标准库 `net/http` 即可实现零外部依赖调用，并配合 `context.WithTimeout`（如 `6s`）保证超时自动降级。
2. **结构化 JSON 输出（`response_format: { "type": "json_object" }`）**：
   - 官方文档硬性要求：**System Prompt 中必须显式包含 `"json"` 字样并给出输出示例**，同时设置合理 `max_tokens`（如 `512`），避免输出截断或偶发空格响应。
   - **为什么推荐 JSON Output 而不是多轮 Tool Calling**：因为 SRS §4.5–4.6 禁止向外部 LLM 暴露设备清单与历史记录；用单次 `json_object` 请求让 DeepSeek 只做「单句语义解析 → 领域无关四元组 `{room, device, action, params}` + 情绪标签 `emotion` + 角色口吻回复 `reply`」，单次 RTT（约 0.6–1.5s）即可返回，然后全部白名单匹配、指代消解、越界拦截与高危确认都在本地 Go 策略层完成——**既零隐私泄露、又快、又 100% 可控**。
3. **密钥安全（`NFR` 安全红线）**：`DEEPSEEK_API_KEY` 只读后端环境变量（绝不入库、不入仓、不暴露给前端）；未配置环境变量时自动无缝走本地 `KeywordFallbackParser`（直接满足 `FR-8.3` 降级验收）。

---

## 3 本地 `sakura` 角色包与 Live2D 渲染架构

### 3.1 本地 `sakura` 角色包一手核查（`/Users/jacklin/Developer/IdeaProjects/Galgame support/sakura`）
- `character.json` 已经具备极规范的角色元数据：
  - 角色名：`夜乃桜`（`id: "sakura"`），含开场白 `initial_message` 与 14 张高清差分立绘（`portraits/*.png`）；
  - **已内置 6 种标准情绪差分映射**：
    - `中性` → `A020.png`（日常待机 / 指令执行成功）
    - `害羞` → `A081.png`（被夸奖 / 采纳管家建议）
    - `请求` → `I180.png`（主动推送习惯建议 `FR-9.3`）
    - `困惑` → `A070.png`（歧义反问 `FR-8.6` / 没听懂）
    - `惊讶` → `A150.png`（高危操作二次确认 `FR-8.5` / 温湿度剧变）
    - `不满` → `A140.png`（白名单拒绝 `FR-8.4` / 设备离线故障 / 守卫拦截）
  - 另含 `voice/`（GPT-SoVITS 模型与参考音频），Web 端首版可选支持浏览器原生 `Web Speech API` 或静态提示音，不强依赖重型 Python TTS 服务。

### 3.2 统一渲染器抽象（`MascotRenderer`）与 Live2D 预留
为兼顾稳定性与进阶可扩展性，前端看板娘插件层（`<MascotLayer />`）通过统一接口解耦渲染实现：
```ts
interface MascotRenderer {
  setEmotion(tone: '中性' | '不满' | '害羞' | '请求' | '困惑' | '惊讶'): void
  setSpeaking(speaking: boolean): void
}
```
- **内置实现 1 — `SpriteRenderer`（默认，零风险）**：直接使用 `sakura` 6 表情立绘（配合 `motion/react` 平滑呼吸/切换动效），并支持用户在「自定义皮肤工坊」里上传自己喜欢的角色图（持久化至 `IndexedDB`）。
- **内置实现 2 — `Live2DRenderer`（按需懒加载）**：基于 `pixi-live2d-display` / `oh-my-live2d` 动态 `import()` 封装，仅当用户在设置中切到 Live2D 模式并指定开源 `.model3.json` URL 时才加载 WebGL 运行时，并在 React 19 `useEffect` 清理阶段严格 `app.destroy(true)` 防止上下文泄漏。

---

## 4 推荐的融合五层架构（完美贴合 `03-概要设计说明书.md`）

| 层次 | 新增模块 | 职责 | 严格边界 |
| --- | --- | --- | --- |
| **展示层（Frontend）** | `ThemeEngine`（`[data-theme]`：`studio` / `sakura-glass` / `ark-hud` / `custom`）+ `<MascotLayer />` + `<ButlerDrawer />` | 多皮肤切换、壁纸/毛玻璃自定义、右下角看板娘表情与气泡、多轮对话与确认卡片、习惯建议采纳/忽略 | 零业务规则，所有执行经 API |
| **接口层（`backend/api`）** | `butler.go`（`POST /api/butler/parse`、`POST /api/butler/execute`、`GET /api/butler/suggestions`、`POST /api/butler/suggestions/{id}/dismiss`） | 鉴权、参数校验、调用策略层与控制层 | 不直接调外部 LLM，不写 SQL |
| **策略层（`backend/policy`）** | `intent.go`（纯函数：关键词降级解析器、白名单匹配、指代消解「它/这个房间」、歧义检测、高危三类判定）+ `habits.go`（纯函数：从日志挖掘高频时段/动作、模板化生成「为什么」解释）+ `llm_deepseek.go`（单句解析适配器，超时/无 Key 自动降级） | 回答「意图是什么、合不合法、需不需要确认、为什么建议」 | 不碰 HTTP、不直接改设备状态 |
| **控制层（`backend/control`）** | 复用既有 `CommandHandler` 与 `ModeRunner` | 经由单一写入点下发确认后的命令，自动写入 `capability_state` + `state_history` + `command_log` + WS 广播 | 不写业务规则 |
| **数据层（`backend/store` + 增量迁移）** | `sql/0010_butler.sql`（增量新增 `butler_dismissed_suggestion` 持久化已忽略建议）+ `command_log` 聚合查询 | 持久化忽略记录、按用户/时段读取 `command_log` | 只做持久化 |

---

## 5 关键结论与风险对策
1. **隐私与架构双达标**：DeepSeek 永远只看单句用户文本，设备白名单、指代消解、歧义反问、高危二次确认和模板化解释全部在 Go `policy/` 纯函数层完成，既满足 SRS §4.5–4.6，又让 `go test ./policy` 可以写出极高覆盖率的确定性单元测试。
2. **答辩容错极稳**：哪怕答辩现场断网或没填 `DEEPSEEK_API_KEY`，系统自动降级到本地中文关键词规则解析器（并在卡片标注「本地规则降级」），`FR-8.1~8.6` 全部 100% 可演。
3. **颜值与深度二合一**：默认 `studio` 皮肤保证正式专业，右上角一键切 `sakura-glass` / `ark-hud` / `custom` 自定义壁纸 + 呼出右下角「夜乃桜」看板娘智能管家，一次性把 **Phase B 视觉加分 + E3 + E4 两项高深度选做** 全部拿下。

---

## 6 参考自研项目 `eidolon-sc-ios` 的 5 项 LLM 与立绘工程模式（一手源码核查）

对照 `/Users/jacklin/Developer/IdeaProjects/eidolon-sc-ios`（`EidolonCore/Sources/EidolonCore/` 与 `tools/build_sakura_pack.py`），以下 5 项已验证模式可直接复用进本项目：

1. **厂商无关的 OpenAI 兼容协议抽象（`ChatProtocol.swift`）**：对话引擎只依赖 `ChatProvider` 接口，通过 `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`（兼容 `DEEPSEEK_API_KEY` 默认值）即可无缝切换 DeepSeek、OpenAI、硅基流动或本地 Ollama，不锁死单一厂商。
2. **非破坏性连通性探针（`ServiceProbe.swift`）**：提供「测试 LLM 连接」接口（`POST /api/butler/probe`），返回 `{ ok, milliseconds, statusCode, model, detail }`，探测失败绝不覆盖现有配置，答辩现场一眼可见当前是「DeepSeek 在线」还是「本地关键词降级」。
3. **纯值状态机「立绘导演」（`StandDirector.swift`）**：抽离纯函数状态机 `MascotDirector`（输入事件：收到回复/情绪标签/开始说话/用户点击/设备告警 → 输出不可变 `MascotDirection { mood, speaking, nod }`），对话逻辑与 `SpriteRenderer`/`Live2DRenderer` 彻底解耦且可 Vitest 单测。
4. **版权资产不入公仓（`tools/build_sakura_pack.py`）**：`sakura/portraits/*.png` 属于本地自有游戏资产，**不提交进公开 Git 仓库**；公开仓内置一个轻量开源 SVG 默认看板娘，同时支持「直接导入本地 `character.json` + `portraits/` 文件夹（存 `IndexedDB`）」或通过 `.gitignore` 忽略的本地目录加载「夜乃桜」，本机演示满血、仓库零版权风险。
5. **情绪与台词结构化分离（`ReplyParser.swift`）**：DeepSeek JSON 输出固定拆分 `{ intent, emotion, reply }`，由前端稳定驱动表情切换与四元组确认卡片，避免正则脆弱解析。

