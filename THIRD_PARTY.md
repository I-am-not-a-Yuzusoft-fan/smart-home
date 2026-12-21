# 第三方开源素材与许可登记（THIRD_PARTY.md）

本仓库为公开教学/课程设计仓库，所有随仓分发的 2D 贴图与 3D 模型均严格选用 **CC0 1.0 Universal（公有领域）** 开源素材，可自由用于学习、修改与再分发。

## 1. 2D / 3D 无缝地面与墙面贴图（Poly Haven，CC0 1.0）

来源：https://polyhaven.com/textures （License: [CC0 1.0](https://polyhaven.com/license)）

| 仓库路径 | Poly Haven 资产 ID | 用途 | 许可 |
|---|---|---|---|
| `frontend/public/textures/wood_living.jpg` | `oak_veneer_01` | 客厅 / 书房 / 走廊 / 默认地板 | CC0 1.0 |
| `frontend/public/textures/wood_bedroom.jpg` | `diagonal_parquet` | 卧室暖色人字拼木地板 | CC0 1.0 |
| `frontend/public/textures/tile_wet.jpg` | `brown_floor_tiles` | 厨房 / 卫生间防滑瓷砖 | CC0 1.0 |
| `frontend/public/textures/stone_balcony.jpg` | `anti_slip_concrete` | 阳台户外石材地面 | CC0 1.0 |
| `frontend/public/textures/wall_plaster.jpg` | `beige_wall_001` | 3D 室内乳胶漆墙面 | CC0 1.0 |

## 2. 3D 室内家具模型（Kenney Furniture Kit，CC0 1.0）

来源：https://kenney.nl/assets/furniture-kit （License: [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)）

| 仓库路径 | Kenney 模型名 | 映射 `item_type` | 许可 |
|---|---|---|---|
| `frontend/public/models/sofa.glb` | `loungeSofa.glb` | `sofa`（沙发） | CC0 1.0 |
| `frontend/public/models/table.glb` | `table.glb` | `table`（茶几） | CC0 1.0 |
| `frontend/public/models/desk.glb` | `desk.glb` | `desk`（书桌） | CC0 1.0 |
| `frontend/public/models/wardrobe.glb` | `bookcaseClosed.glb` | `wardrobe`（衣柜） | CC0 1.0 |
| `frontend/public/models/lamp.glb` | `lampRoundFloor.glb` | `lamp` / `desk_lamp`（灯具） | CC0 1.0 |
| `frontend/public/models/bed.glb`（可选） | `bedDouble.glb` | `bed`（双人床，缺失时自动程序化兜底） | CC0 1.0 |
| `frontend/public/models/tv.glb`（可选） | `televisionModern.glb` | `smart_tv`（智能电视，缺失时自动程序化兜底） | CC0 1.0 |

## 3. Go 依赖：HomeKit 控制器

| 模块 | 版本 | 用途 | 许可 |
|---|---|---|---|
| `github.com/shabunin/hkontroller` | v0.2.0 | HomeKit IP 配件（HAP）pair-setup / pair-verify、加密会话、特征读写；`homekit-lan` 插件使用 | Apache-2.0（derived from `github.com/brutella/hap`） |
| `github.com/miekg/dns` | v1.1.73 | 向不主动组播的 HomeKit 配件发单播 mDNS 查询 | BSD-3-Clause |
| `github.com/shabunin/dnssd` | v1.2.15-0.20261022152643-c00f6182bb5f | 在 loopback 上注册 HomeKit 配件的本地 mDNS 代理（fork of `brutella/dnssd`） | MIT |

来源：<https://github.com/shabunin/hkontroller>、<https://github.com/miekg/dns>、<https://github.com/shabunin/dnssd>。本项目只通过其公开 API 集成，未复制或修改其源码；许可证文本随 Go module 分发。

## 4. 原创程序化模型与 2D 俯视矢量图例

其余智能家居设备（吸顶灯、氛围灯带、空调、旋转落地扇、双开窗帘、电动推窗器、智能门锁、加湿器、空气净化器、智能插座、4 类传感器）及运行时自定义类型（FR-2.4）的 3D 复合模型与 2D 建筑俯视矢量图例均为本仓库原创代码生成（MIT）。

## 夜乃樱 Web 渲染

- `frontend/public/yoruno/` 的角色资源来自本地 AI 桌宠项目的夜乃樱角色包，仅复制 Live2D 模型及其依赖。未确认模型的公开再分发许可，公开发布前请核对原作者授权。
- [Live2D Cubism Core for Web](https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js) 存放在该目录，保留原始版权声明及许可链接。
- 前端使用 [PixiJS](https://github.com/pixijs/pixijs) 和 [pixi-live2d-display](https://github.com/guansss/pixi-live2d-display) 的 Cubism 适配器。
