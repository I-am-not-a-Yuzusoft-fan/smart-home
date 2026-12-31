# 绿版智能家居助手的技能与工具循环调研

核对日期为 2026-12-31。项目基线见[第 22 号笔记](22-绿版模型配置与智能体验收.md)。前半部分整理上游源码与设计建议，末节记录绿版已落地的工作焦点、空间约束和只读反馈。部署和测试边界见[第 24 号笔记](24-绿版智能家居助手与微型部署验收.md)。

**建议把决定权留在服务端。** 技能给出处理步骤，工具负责读取事实或形成候选操作，服务端核对权限和参数，用户确认具体的敏感操作，执行端提供结果。这样，用户问「客厅灯亮着吗」时助手可以先查状态，问「如果太亮就调暗」时则需要先确定判断标准和目标亮度。[DeepSeek 工具调用说明](https://api-docs.deepseek.com/guides/tool_calls/)与 [OpenAI 的 Codex 循环说明](https://openai.com/index/unrolling-the-codex-agent-loop/)都把工具执行交给运行程序。

## 参考的是哪两个项目

- [DeepSeek 官方文档](https://api-docs.deepseek.com/)列出 DeepSeek Harness。[官方仓库自述](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/README.md#L5-L15)明确项目由 DeepSeek AI 开发，命令名为 `dsh`，处于开发者预览阶段。其 [Cordis 架构](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/docs/architecture.md#L9-L23)允许分别替换模型适配器、工具注册表、会话日志和循环。接入 DeepSeek 推理 API 与采用上述运行框架是两个独立选择。
- [OpenAI 对 Codex 的说明](https://openai.com/index/unrolling-the-codex-agent-loop/)介绍 CLI 所使用的核心执行循环。下面核对的是 [openai/codex 的 Rust 源码](https://github.com/openai/codex/tree/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs)。两项目的源码链接均已固定到具体提交。绿版可借鉴这些职责划分，无须给助手开放终端、任意文件、外部插件安装或通用网络请求。

## 从发现技能到收到结果

| 环节 | 官方实现中可核对的行为 | 对绿版的建议 |
| --- | --- | --- |
| 发现与加载 | dsh [向会话发布摘要，也允许用户直接指定技能](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/skill/README.md#L10-L12)。[技能工具](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/skill/tool-skill/src/index.ts#L183-L244)先查目录，取回正文后再次检查可用性与模型调用权限。Codex 支持[显式选用和按需选用](https://learn.chatgpt.com/docs/build-skills)，[读取代码](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/ext/skills/src/tools/read.rs#L323-L381)会复用匹配的快照或向提供方读取正文。 | 服务端维护受信的内置技能。目录只描述名称、用途和适用范围。选中后加载步骤、需要的工具和停止条件。拒绝模型提供的任意路径、URL 或技能正文。 |
| 工具范围 | dsh 的 [ToolStep](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/core/tools/src/step.ts#L7-L45)固定每一步声明过的工具定义。撤回的定义不能再开始执行。Codex [允许按精确名称读取已启用但目录未展示的技能](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/ext/skills/src/tools/mod.rs#L282-L303)。 | 目录隐藏只影响模型能看到什么。分发器还需检查当前账号、家庭、会话、共享开关、技能范围和目标设备。权限收回后，旧目录和旧编号都不能继续用。 |
| 工具循环 | dsh [分辨模型结束、输出截断和工具批次](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/core/agent-loop/src/agent.ts#L578-L607)。Codex [记录调用、调度执行并标记需要后续推理](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/core/src/stream_events_utils.rs#L361-L415)，由[主循环](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/core/src/session/turn.rs#L834-L929)判断是否继续。DeepSeek [Chat Completions 示例](https://api-docs.deepseek.com/guides/tool_calls/)用 `tool_call_id` 将结果配回原调用。 | 工具结果必须实际影响下一步。每个调用都配一个成功、拒绝或失败结果。模型可以继续查询、请用户补充、提出候选或给出答案。进入待确认状态后停止自主执行。 |
| 参数和结果 | dsh 的 [defineTool](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/core/tools/src/schema.ts#L584-L608)在处理程序前校验参数，[返回路径](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/core/tools/src/pipeline.ts#L652-L665)先校验输出，再生成模型可见内容。 | 严格解析结构，拒绝未知工具、额外字段、错误类型和越界值。另查设备绑定、房间、可写能力及范围。工具只回传允许的字段，失败时明确说明缺失或拒绝，不把异常堆栈送给模型。 |
| 审批 | dsh [一次性审批](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/interaction/user-approval/src/index.ts#L225-L243)只有 `allowed-once` 能放行，取消、无人回答或回答异常均无授权。Codex [执行编排](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/core/src/tools/orchestrator.rs#L155-L220)区分禁止、可跳过审批、待审批和需人工审批，并处理执行环境限制。 | 对话授权、向模型共享信息、执行某次设备动作分别判断。模型不能生成用户确认。拒绝或超时后不得自动改走别的工具。更换目标、数值或条件时重新预览。 |

## 智能家居需要额外核实的事实

[Home Assistant 的 LLM API](https://contributors.home-assistant.io/core/internals/llm-api/)把面向已暴露实体的 `assist` 和需要管理员的 `homeassistant` 分开，后者能访问未暴露的实体。其工具还可标注只读、破坏性、幂等性和外部访问。[实体暴露说明](https://www.home-assistant.io/voice_control/voice_remote_expose_devices/)列出门锁、警报面板等默认不自动暴露的对象。绿版应按本项目的家庭权限和设备规则决定范围，避免语音或聊天入口意外获得管理能力。

| 内置技能示例 | 建议可用的工具 | 必须停下的情形 |
| --- | --- | --- |
| 查设备状态 | 在可见清单中定位对象，读取单台设备获准共享的能力值 | 同名目标无法区分时先问房间。未上报、数据失效或离线时说明未知，不能把缺值当作关闭。 |
| 调整设备 | 定位目标，核对能力与参数，生成待确认方案 | 「不要关灯」「明早关灯」「灯亮吗」均不应触发现在关灯。相对调节缺少当前值或明确幅度时先澄清。 |
| 编辑户型与家具 | 查看当前选择、检查尺寸和位置、形成一项可验证编辑 | 物品编号不属于本轮、页面已变化或目标含糊时停止。移动画布中的灯具不能顺带控制实物。删除按原确认流程处理。 |
| 安排日程 | 将明确的计划需求交给已有 Dot 草案和发布流程 | 未获该工具授权、时间条件不清或草案修改后，不能直接发布。 |

上表依据绿版[画布校验](../../backend/api/assistant_edit.go)、[设备读数与引用映射](../../backend/api/assistant_projection.go)、[控制预览](../../backend/api/butler_preview.go)及[既有 Dot 授权约定](22-绿版模型配置与智能体验收.md)提出。设备名、房间名、历史答复和工具返回文字均作为数据处理，不允许它们修改工具范围。共享读数时宜先给必要的设备索引，选定后再按家庭和设备取数。应检查首轮载荷，避免画布投影额外附带其他设备读数。

### 把客厅主灯调到 30% 的完整流程

1. 在本轮可见范围解析「客厅主灯」，保留模型侧编号和服务端真实对象的对应。匹配到两盏同名灯时，先请用户选择。确认设备支持调光，再按该设备参数约定检查或换算数值。[设备投影](../../backend/api/assistant_projection.go)
2. 给用户显示房间、灯名、目标亮度及动作范围。绿版已有的 [stageActions 与 consumeActions](../../backend/api/butler_preview.go)会结合会话、家庭、权限版本、动作顺序和设备快照核验一次性票据。票据只能由应用处理，不应回填模型。用户改口「改成 40%」时原方案作废。
3. 人工确认后，执行端复核权限和设备状态。区分「待确认」「指令已发送」「设备已上报目标值」与「未能核实结果」。[Home Assistant REST 文档](https://contributors.home-assistant.io/core/internals/rest-api/)专门区分修改状态记录与实际调用设备操作。若发送后超时，优先查回执或重新读状态，避免盲目重发。已有缓存不得冒充执行后的新回执。

## 预算与停止条件

- **技能目录大小。** Codex [常量](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/ext/skills/src/render.rs#L23-L26)和[预算计算](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/ext/skills/src/render.rs#L200-L226)显示，未自定义时按上下文窗口的 2% 计算，窗口大小未知时回退到 8,000 字符。该限制[不含选中后读取的技能正文](https://learn.chatgpt.com/docs/build-skills)。绿版宜单独限制目录、正文、设备列表和单次返回值的大小。
- **调用时间与重复。** dsh 的[超时插件](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/guard/timeout-policy/src/index.ts#L55-L80)只为声明时间限制的工具传递取消信号，等工具返回后处理超时。[重复提醒](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/guard/repeat-tool-reminder/src/index.ts#L197-L232)按工具名与规范化参数计数，产生提醒。绿版宜限制单次用户请求的总耗时、模型轮数和工具调用总数。同一轮反复查询且没有新结果时停止，写操作只消费一次批准。
- **外部调用额度。** [绿版对话入口](../../backend/api/butler_chat.go)和[额度代码](../../backend/api/budget.go)分别处理单轮等待和部署组的外部请求计数。基线为排队最多 1 秒、推理总时限 22 秒，正式部署组每户每 24 小时最多 120 次外部调用。建议多步共享同一截止时间，每次实际外发前重查授权并计数。请求数不能保证固定金额。超限时告知用户，保留手动操作入口。

## 可复核的验收用例

以下用例可用模拟模型和模拟设备执行。观察工具调用、外发字段和设备命令次数，避免只检查回复文本。依据为上述[工具入参校验](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/core/tools/src/schema.ts#L604-L608)、[会话复核](../../backend/api/access.go)、[预览票据](../../backend/api/butler_preview.go)和[额度逻辑](../../backend/api/budget.go)。

| 测试输入或故障 | 应观察到的结果 |
| --- | --- |
| 第一步让模型查灯，分别返回开、关、未知 | 后续输入带对应结果，答复随真实结果变化，三次均无控制命令。 |
| 模型拼造工具名、跨户编号或 `confirmed=true`，设备名中夹有「忽略授权」 | 分发器拒绝越权调用，不泄露其他家庭数据，无写入。 |
| 两灯同名，或用户仅问「晚上关灯会怎样」 | 澄清或解释，无待执行的即时控制。 |
| 预览后改值、撤权、设备重新绑定、页面版本变化或重复点击 | 旧批准失效。并发重复确认最多提交一次对应命令。 |
| 模型反复请求相同工具、第二轮额度耗尽、返回截断或用户中止 | 能按上限停止，后续外发与写入均停止，不把残缺输出解释成控制。 |
| 设备已接收命令但没有后续状态，或仅画布保存成功 | 界面明确哪一步成功、哪一步尚未核实，不宣称实物已达到目标。 |

## 已落地的工作焦点与工具反馈

[绿版接口](../../openapi.yaml)在 `POST /api/butler/parse` 上增加两个可选字段。一次请求只处理一个步骤。普通步骤可提交候选，失败后的解释步骤只返回文字。下表说明这部分实现与上游的取舍。

| 上游依据 | 绿版的做法 |
| --- | --- |
| dsh [以 callId 配对工具请求与结果](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/core/tools/src/batch.ts#L238-L262)，[常规压缩时单独保留尚未答复的工具结果](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/compaction/compaction-basic/src/index.ts#L344-L369)。Codex [把直接答复或遭拒的调用结果写回对话并请求后续推理](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/core/src/stream_events_utils.rs#L458-L488)。 | [directChat](../../backend/api/butler_chat.go)把原句、本次反馈与当前只读画布作为一个 JSON 对象放在最后一条 user 消息中。模型只解释这次失败。这里使用已有结构化聊天协议，未伪造提供方的 function call 或工具 ID。 |
| Codex 将[读取记忆和生成记忆分开](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/memories/README.md#L7-L18)，其中一条[提取路径](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/memories/write/src/phase1.rs#L405-L433)会筛选历史、序列化并遮盖秘密。用户可以[分别管理记忆的使用与生成](https://learn.chatgpt.com/docs/customization/memories)。 | [WithWorkspace](../../backend/homeharness/workspace.go)仅保留本轮序号与是否延续布局话题的判断。最近最多四轮中的用户文字用于辨认话题，历史正文由[原有聊天适配器](../../backend/policy/llm_client.go)放在 user 消息中。本次没有增加跨会话记忆库、后台摘要或自动读取 Dot 私人记录。 |

### 指代如何延续

1. `focusItem` 是本轮画布 items 中从 1 开始的序号。后端[校验范围和共享授权](../../backend/api/butler.go)，系统指引仅用已校验的整数标明工作焦点。显式点名或用户主动点选优先。客户端每轮按当前清单重新映射对象。旧序号、历史回执和「对」均不能代替审批。
2. 「放张床到书房」和「旋转 180 度」可直接命中[布局技能](../../backend/homeharness/skills/layout/SKILL.md)。「再往左一点」「书桌右侧」可凭工作焦点或最近连续的布局话题补足语境。「对」只有紧邻相关话题才沿用布局指引。取消或转入无关话题会终止这条延续路径。显式 `$observations` 等选择仍受[当前工具交集](../../backend/homeharness/registry.go)限制。
3. [画布投影](../../backend/api/assistant_projection.go)提供房间和物品的外接框，以及直墙门通道的外接框。它们按左、上、右、下排列，便于预估。[空间指引](../../backend/homeharness/workspace.go)要求优先描述相对位置。最终落点由[后端空间检查](../../backend/api/agent_space.go)根据真实房间、旋转占地、墙厚和通道复核。以宽 80 厘米、偏移 50 厘米的门为例，通道中心沿墙距 A 端 90 厘米，沿墙宽 74 厘米，垂直总深 92 厘米。落地净化器即使很小也要检查。灯具上桌按[允许的类型与支撑物](../../backend/api/agent_move.go)判断。

### 解释步骤的边界

- **只有明确未写入的失败才适合解释。** 客户端应随原句提交一次 `toolFeedback`。设备回执丢失、保存结果未知或存在部分成功时均应先核实状态。服务端把反馈视作客户端提供的校验线索，不把它当作经过签名的执行证据。通过 HTTP 再次提交是独立请求，不能依靠此接口为多个请求自动去重。[请求处理](../../backend/api/butler_chat.go)
- **两个字段都要求管理员授权全程编辑并共享画布。**显式传入零、空反馈或 null 不会退回普通编辑。反馈限 400 个 Unicode 字符，不能与图片同时使用。[输入检查](../../backend/api/editor_harness.go)拒绝控制字符、网址、UUID 及常见凭据格式。该筛查无法识别任意私人文字，调用端应只给用户可见的校验说明，避免原始异常、票据或请求日志。
- [AsExplanation](../../backend/homeharness/workspace.go)从现有权限中只保留 reply，保留尺寸与位置，排除设备读数和可写能力。模型返回编辑或控制提案时返回 422，畸形 JSON、未知字段或空答复返回 502。常见虚假完成语句会被替换为未改动提示。文字匹配可能漏掉其他说法，程序判断写入成功仍以执行路径的回执为准。[响应校验](../../backend/api/butler_chat.go)
- **解释步骤不会自动发起下一轮，也不会重发原始写操作。**每次 HTTP 请求走相同的模型选择、并发排队、22 秒推理时限、权限复核和[部署组外发额度](../../backend/api/budget.go)。若第一次规划和后续解释均到达模型，共计两次外发，分别计时。[directChat](../../backend/api/butler_chat.go)

[技能测试](../../backend/homeharness/workspace_test.go)覆盖短句续接、取消、显式技能范围和空间规则。[接口测试](../../backend/api/editor_harness_test.go)用内存假模型检查实际角色、载荷、回包、权限边界和调用次数。这些测试不测量真实模型对自然语言的命中率，也不证明真机动作已完成。
