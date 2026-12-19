# Orca Team

Orca Team 把桌面工作台、手机端、团队项目和公司的订阅账号管理接到同一个门户。成员在自己的工作区处理任务，选择要发布的成果交给同事。公司管理员统一选择订阅，成员直接在工作区选模型。

本版以 Orca 1.4.310 为基础，目标平台是 Linux ARM64。电脑使用原版桌面 Web，手机使用 Expo。两端连接同一个工作台，可以接续会话、处理审批、修改 Bot 的模型和思考强度。个人工作台休眠后，从门户重新进入会唤醒原实例。

- **成员**在自己的工作台使用上游 Orca 的全部方法，以原生 CLI 运行 Claude Code、Codex 和 Antigravity（agy），默认使用公司管理后台选定的公司账号（凭据留在宿主机，按请求注入）；本地 Qwen 作为 Codex 的 `qwen` 配置档。外网按成员单独开放，由防火墙限定为只能访问公网；需要经代理访问的站点走宿主机上的成员外网代理 `172.30.250.1:3128`，它拒绝一切宿主机和内网地址。见[运行说明](docs/OPERATIONS.md#工作台里的原版功能)。
- **管理员**在「公司管理后台 → 订阅管理」选择公司账号，查看已用、剩余额度及重置时间。普通成员看不到这些账号和统计。

## 当前状态

测试站 gbos.aeroxspace.com 运行 Orcad `0.1.0+46192504300e`（Web `65d3aa5c…`），对应 iPhone Safari 修复合并后的 main。

| 项目 | 状态 |
| --- | --- |
| 原版 Orca 全部功能 | 已开放（PR #1） |
| 三家原生 CLI 经宿主侧代理使用公司后台账号 | 已上线（PR #1、#4） |
| 成员外网与防火墙 | 已上线（PR #2） |
| 宿主机代理端口 `172.30.250.1:3128` | 已上线（PR #3） |
| 手机和电脑添加照片、文件（工作区聊天和 Bot） | 已修复 |
| iPhone Safari 选择器不弹出、一直转圈 | 已修复 |
| 成员容器进程上限 1024 | 已上线 |
| 本人门户登录、后台切换账号、agy 重新登录 | 待负责人操作 |

部署细节、回退方法和待办见 **[交接文档](docs/HANDOFF.md)**。

## 从干净源码开始

| 目标 | 需要准备 | 入口 |
| --- | --- | --- |
| 检查公开源码 | Git、Python 3.11+ | 下方第一组命令 |
| 完整复建本版程序 | Linux ARM64 普通用户、系统工具、473 项锁定输入 | [离线依赖、编译与故障处理](docs/BUILD.md) |
| 将程序部署到受管站点 | 通过校验的构建目录、站点配置、数据库、挂载和版本回退材料 | [部署与回退](docs/DEPLOY.md) |
| 使用或维护工作台 | 已登记身份和已配置的运行环境 | [运行说明](docs/OPERATIONS.md) · [交接文档](docs/HANDOFF.md) |

```bash
git clone https://github.com/zjoull123-star/orca-team.git
cd orca-team
git rev-parse HEAD
python3 -IB scripts/verify.py --snapshot
```

**公开仓库本身不能独立完成离线构建。** 请向维护者取得与 [输入锁](build/inputs.lock.json) 匹配的私有依赖包。包中包括离线包缓存、编译工具和按摘要复用的原生组件。已有解开的依赖目录时，在仓库根目录运行以下命令。若目录不同，先修改第一行。

```bash
INPUTS="$HOME/orca-build/inputs"
OUT="$(mktemp -d "$HOME/orca-build.XXXXXXXX")/output"
python3 -IB scripts/rebuild.py --inputs "$INPUTS" --out "$OUT" --snapshot --smoke
```

成功时最后一行是 `Build complete. No deployment or provider calls.`。构建不会安装服务或发送模型消息。站点账号、密钥、数据库、设备绑定和用户卷单独保管。复建程序不能恢复这些数据。

## 代码地图

| 入口 | 用途 |
| --- | --- |
| [src/gbos.mjs](src/gbos.mjs) | 门户、工作台跳转、设备和项目身份的衔接 |
| [src/account-routes.mjs](src/account-routes.mjs) · [native/accounts](native/accounts) | 公司管理员的订阅管理、原版登录流程、账号选择和额度 |
| [src/workspace.mjs](src/workspace.mjs) · [native/bridge](native/bridge) | 连接原生工作台与团队模型队列 |
| [team/program/services](team/program/services) | 项目工作台、版本、讨论、Git 交付、权限与 PostgreSQL |
| [team/web03](team/web03) · [stage/edge](stage/edge) | 项目与个人工作台的边缘入口 |
| [native/upstream](native/upstream) · [native/source/native24](native/source/native24) | 已应用 Team 改动的 Orca 桌面与 Expo 源码、手机适配层 |
| [profiles](profiles) | 从共用源码还原项目基础版和个人工作台的差异 |
| [platform](platform) · [ops](ops) · [packaging](packaging) | 部署模板、控制器、发布和回退工具 |
| [scripts](scripts) · [build](build) | 构建、依赖清单、上游差异和导出检查 |
| [tests](tests) · [native/test](native/test) | 协作交接、项目能力、跨端与账号管理的隔离验证材料 |

## 版本与许可

本版 Orcad 为 `0.1.0+46192504300e`。请以 [发布参考清单](build/release-reference.json) 中的完整 Web 摘要区分同一服务版本的不同前端。上游来源与许可见 [THIRD_PARTY.md](THIRD_PARTY.md)。[历史开发计划](docs/history/PLAN.md)和[测试矩阵](docs/history/MATRIX.md)仅供追溯。
