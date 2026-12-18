# Orca Team

Orca Team 把桌面工作台、手机端、团队项目和公司的订阅账号管理接到同一个门户。成员在自己的工作区处理任务，选择要发布的成果交给同事。公司管理员统一选择订阅，成员直接在工作区选模型。

本仓库整理自 R2 测试版，包含可阅读、可修改的源码和构建工具。当前基线为 Orca 1.4.310，Linux ARM64，Orcad `0.1.0+689585053a73`。构建默认使用示例域名，不会接入真实站点。

## 开始开发

在仓库根目录使用 Python 3.11 或更高版本检查源码。此步骤不联网，也不会启动服务。

```bash
python3 -IB scripts/verify.py --snapshot
```

已有离线依赖目录时，在 Linux ARM64 上用普通用户构建。将 `INPUTS` 指向按[离线构建说明](docs/BUILD.md)准备的私有目录，`OUT` 指向仓库外尚不存在的目录。

```bash
python3 -IB scripts/rebuild.py --inputs "$INPUTS" --out "$OUT"
```

编译会生成桌面和手机资源、Orcad 服务和启动器、订阅管理服务与页面、Team 网关及本地 CLI。个人身份、历史数据、服务配置、厂商程序、构建缓存和镜像独立保管。只有源码时可做代码审阅与基础检查，完整离线构建还需要锁定的外部依赖。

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

## 使用边界

- 管理员在「公司管理后台 → 订阅账号」管理 Claude Code、Codex 和 Antigravity。普通成员在「工作区对话」中选择云端服务或本地 Qwen。更换订阅后保留个人记录，新账号从下一条消息开始接收上下文。
- 项目成员各自使用工作副本，显式发布的版本和讨论才进入团队协作。上游工作台的部分 RPC 在受管环境下受限，云端 CLI 入口用于文字对话。
- [构建与核对](docs/BUILD.md)说明如何从干净源码复建。[运行与配置](docs/OPERATIONS.md)说明部署需要另外提供的内容。历史[开发计划](docs/history/PLAN.md)和[测试矩阵](docs/history/MATRIX.md)保留阶段背景。
- 上游许可和来源见 [THIRD_PARTY.md](THIRD_PARTY.md)。建议先使用公司私有仓库，按团队权限分配访问。
