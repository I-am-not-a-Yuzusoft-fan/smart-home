# 双实例本机验证

从 `backend` 目录运行。每轮使用独立、已迁移的测试数据库，两个本地服务实例共用这一个库。同一轮应使用同一活动渠道、组名、会话密钥和注册组码。客户端从 `HOUSEHOLD_REGISTRATION_CODE` 读取组码。服务端关闭演示和种子，设置 `MIJIA_TRANSPORT=test`。负载只使用新建的模拟灯。请勿把真实家庭数据放进测试库。

```sh
go test ./cmd/microbench
go run ./cmd/microbench --ports 18841,18842 --homes 1 --workers 24 --requests 1500
go run ./cmd/microbench --ports 18841,18842 --homes 2 --workers 24 --requests 1500
go run ./cmd/microbench --ports 18841,18842 --homes 3 --workers 24 --requests 1500
go run ./cmd/microbench --ports 18841,18842 --homes 3 --workers 24 --duration 15m --rate 8
```

每条命令需要新测试库或新的空 schema，每户注册一个随机管理员并创建八台模拟灯。程序不清库。端口参数只接受两个互不相同的十进制端口号。HTTP 与 WebSocket 都固定连接本地回环地址，禁用代理及重定向。为兼容本机 Docker 的安全 Cookie，客户端显式向这两个端口附加本轮会话。报告不包含组码、账号、密码、Cookie、响应原文或设备标识。

## 怎样比较

- 每户在两个进程各保持一条 WebSocket，检查首帧范围、序号、后续事件和跨进程状态收敛。负载前后互换写入端，使用专用亮度值测量同进程和跨进程可见时间。单户轮次没有跨户负例。两户、三户轮次遍历所有有方向的家庭配对，在两个端口分别测试状态、历史、保护读取和命令写入。
- 每户先用同一请求号同时请求 20 次，检查一致的回执、唯一日志和一次亮度变化。适配器实际调用次数另由 `TestTwoWorkersDispatchSameIntentOnlyOnce` 验证。退出后立即带旧 Cookie 在两个进程重试读取和写入，并核对原有连接收到撤权消息。
- 计时阶段按十次一组混合大屏快照、物品列表、当前状态和调节亮度，比例约为 20%、20%、30%、30%。`--rate` 是全组目标请求率，默认按工作线程能力尽快发出。固定时长结束时等待在途请求返回。统计包含完整 HTTP 响应读取时间，排除注册、建灯、独立核验和退出。对比版次和户数时保持数据库连接上限、模拟延时、客户端工作线程和主机负载尽量一致。
- `load.success` 要求状态码与响应内容都匹配。`load.conflicts` 只统计亮度写入明确返回的 409 `CONFLICT`。其他异常单列并使程序非零退出。状态码 0 表示未取得完整响应。响应体字节数与 WebSocket 消息字节数不包含传输协议开销。
- `load.conflictReasons` 仅按固定文案记录分类和次数。`busyOrRebound` 表示设备被占用或绑定变化，`queueFull` 和 `waitExpired` 分别表示队列已满、等待超时，`staleState` 和 `superseded` 分别是状态版本过期、意图已落后。`protected`、`reusedID`、`other` 记录保护期、请求号冲突和未识别的冲突。分类不能代替查验每个命令的最终结果。
- 混合压测使用绝对亮度指令，故意不携带 `expectedUpdatedAt`，测量同一能力密集写入时的吞吐和拒绝原因。界面编辑带版本号，另用 `python -B scripts/check_command_conflicts.py stable result.json`（仓库根目录运行）验证同版草稿相撞、原请求重放、手动重确认和旧草稿阻断。将 `stable` 换成 `latest` 可重复绿版测试。
- 成功读写、冲突和各操作分别统计耗时。延迟使用毫秒，向上取整至 0.1 毫秒，再按最近秩计算 P50、P95、P99。样本数很少的跨进程标记仅供核对收敛。亮度事件时间差从服务端记录的时间算到本地读完帧，包含事务完成及推送等待。跨进程快照可能合并中间变化。

## 故障注入

两台服务另设 `SIMULATOR_FAILURE_RATE=0.30`，客户端添加 `--failures`。每户在计时前逐笔写入 30 个不同亮度。成功需恰好增加一条历史，失败需保持数值、时间戳和历史条数不变。另一端重放原请求后再次核对三者以及唯一日志。检测到的比例会随随机抽样变化。

```sh
go run ./cmd/microbench --ports 18841,18842 --homes 3 --workers 24 --requests 1500 --failures
```

该模式仅接受亮度写入明确返回的 503 `DEVICE_UNAVAILABLE` 为预期模拟失败。超时、普通 503、越权、不同回执及失败后状态改变均使本轮失败。核验阶段若首个并发批次或可见性标记明确失败，客户端会另发新的模拟测试请求，失败次数单列。计时阶段不会重试。
