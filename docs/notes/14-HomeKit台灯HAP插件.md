# 14 HomeKit 台灯 HAP 插件

> 时间：2026-12-01。对应 spec #84；实现分支 `feature/homekit-plugin`。
> 范围：单台 HomeKit 台灯的局域网配对、开关/亮度/色温控制与命令后读回。

## 1 为什么需要它

米家台灯 1S（MJTD01SYL）在本机探测结果：

- TCP `80` 开放（HomeKit HAP），TCP `55443`（Yeelight LAN）、UDP `1982`、UDP `54321`（miIO）不可用。
- 因此 `mijia-lan` 无法控制它；spec #76 的 #80 已按型号核验条款缩小范围。
- 小米中枢网关不是“打开 Wi-Fi 设备局域网控制”的开关；官方 HA 集成文档把 LAN control 描述为只控制同 LAN 的 IP 设备的 partial local mode，且中枢在 LAN 时 LAN control 不生效。

所以新增 `homekit-lan` 编译期插件，复用 #77 的驱动注册表/MultiAdapter 与 #78/#79 的状态/探测/接入链路。

## 2 实现

- 包：`backend/device/homekit`，`Driver.Name() = "homekit-lan"`。
- HAP 客户端：`github.com/shabunin/hkontroller v0.2.0`（Apache-2.0，derived from `brutella/hap`），负责 pair-setup/pair-verify、加密会话、特征读写与 mDNS 发现。
- 配对存储：`HOMEKIT_PAIRING_STORE`，默认 `.cache/homekit-pairings`（gitignored）；保存控制器长期密钥与 pairing，不提交。
- 绑定：`item.attrs.binding = { accessoryId?, name?, ip, paired? }`；只放非敏感信息。`paired` 由接入向导在配对+测试成功后写入，仅用于前端是否展示控制。
- 设置码：`POST /api/items/{id}/homekit/pair` 的 `setupCode` 只在本次请求中使用，不落库、不回显、不写日志。
- 探测：`POST /api/items/{id}/probe`，区分未发现、未配对、鉴权失败、无 Lightbulb 服务；不写状态/历史/命令日志。
- 能力映射：
  - On（HAP `25`）→ `on` bool；
  - Brightness（`8`）→ `brightness` 0–100；
  - ColorTemperature（`CE`）→ `color_temp` K；HAP 标准用 **mireds**（1e6/K），若配件声明范围 >1000 则按 Kelvin 处理。
- 写后读回：`GetCharacteristic`，返回 `device.ReportedValue`，控制层把状态/历史/WS 来源写为 `device`。
- 单一写入点：插件不写库、不广播；失败只写 `command_log`。

## 3 真实设备手工验收步骤

前提：台灯与 API 所在电脑同一局域网，路由器未开 AP 隔离/VLAN 隔离；API 进程允许 mDNS（UDP 5353）与 TCP 80。

1. 启动后端；首页/接口可访问。
2. 在类型管理里选择 `HomeKit 台灯`（或拖入该类型），打开接入对话框。
3. 填台灯 IP（如 `192.168.4.2`）；可填 Home App 里的配件名/配件 ID 辅助匹配。
4. 输入 HomeKit 8 位设置码，点「配对」；成功后再点「测试连接」应显示可用。
5. 保存绑定；控制面板应出现开关/亮度/色温。
6. 依次控制开、亮度、色温；确认 `capability_state.source=device`、更新时间更新，平面图/设备列表/控制面板三处一致。
7. 把台灯断电或填错 IP：命令应失败，只写 `command_log`，状态不变；Probe 应区分不可达/未配对/鉴权失败。
8. 确认设置码未出现在 item.attrs、数据库、日志、接口响应或前端持久化中；配对密钥只在本地 store。

## 4 已知限制

- **mDNS 发现是前提**：当前库通过 `_hap._tcp` 发现配件，没有直接按 IP 构造配对的公开 API。本机 Windows 探测未发现 `192.168.4.2` 的 HomeKit 广播（TCP 80 可达），可能是防火墙/组播/AP 隔离；若真机也无法发现，需要：
  - 放行 Windows 防火墙的 UDP 5353 / 允许 Go 进程入站组播；或
  - 后续给 HAP 客户端补一个“按 IP+端口”的直接连接入口（需要改库/自有实现）。
- 第一版只支持单台台灯；多配件桥、摄像头、门锁、BLE/Thread 不支持。
- 前端 `attrs.binding.paired` 只是“是否展示控制”的 UI 提示，不是授权；后端始终以本地 pairing store 为准。删除 pairing store 或配件恢复出厂后，界面可能仍显示已绑定，命令会以「尚未配对」失败，需要重新配对并保存。
- 不做外部 App 改状态的实时事件同步/后台轮询；只保证命令路径 + 成功读回。
- 不接米家云、Home Assistant、中枢网关 MQTT。

## 5 来源与许可

- `github.com/shabunin/hkontroller` v0.2.0，Apache-2.0；登记在 `THIRD_PARTY.md`。
- HAP 特征类型：Lightbulb `43`、On `25`、Brightness `8`、ColorTemperature `CE`。
- 参考：[hkontroller](https://github.com/shabunin/hkontroller)、[Home Assistant Yeelight 集成](https://www.home-assistant.io/integrations/yeelight/)。
- 本仓库只通过库的公开 API 集成，未复制或修改其源码。
