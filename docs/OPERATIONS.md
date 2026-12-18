# 运行与配置

从空目录开始请先读[源码复建](BUILD.md)。部署前请按[部署与回退](DEPLOY.md)核对版本、服务和数据目录。

## 从哪里读代码

| 用户动作 | 服务端路径 |
| --- | --- |
| 从门户进入个人工作台 | `src/gbos.mjs` → `src/personal-wake.mjs` → `stage/edge` → 个人工作台网关和 Orcad |
| 从团队项目编辑、导入与发布 | `src/project.mjs` → `team/program/services/access-gateway` → `team-api/postgres` 与 `runtime-manager` |
| 管理公司订阅 | `src/account-routes.mjs` → `src/account-directory.mjs` → `native/accounts/service.ts` |
| 工作区发消息 | `src/workspace.mjs` 或 `src/panel.mjs` → `src/queue.mjs` → `src/dispatch.mjs` 与 `src/turn.mjs` |
| 原版电脑和手机接续会话与 Bot | `native/upstream/src/renderer/src/web` 和 `native/source/native24` → 同一工作台的原生会话 |

后台按登记的公司管理员身份和当前项目权限共同校验。普通项目负责人没有公司订阅管理权。订阅配置按公司保存在独立的私有目录。成员收到模型选项与自己的回复。停用服务、变更订阅和成员权限变化分别在服务端处理。

## 机器专属输入

上传版用 `example.invalid`、`/home/orca` 和带 `EXAMPLE` 的目录名表示本机配置。保留相应的匹配与权限检查。部署到新的受管环境前应在仓库外生成机器专用配置及清单，并对照站点现有的身份和卷绑定。旧程序清单只用于识别父版本。

| 配置类别 | 保管方式 |
| --- | --- |
| 身份和入口 | 由管理员配置 Access 租户、受众、已允许的域名、证书、工作台域名绑定和成员名单 |
| 成员登记 | 维护目录中的 `state/enrollment-email` 由管理员单独提供。与待登记身份摘要不一致时停止操作 |
| CLI 与账号 | 使用受管主机上已安装的 CLI 和独立的公司配置目录。不要把登录文件、回调地址、密钥或原始授权输出复制到源码 |
| PostgreSQL、用户卷与私有记录 | 各自备份与恢复。源码仓库不包含数据库、对话、个人仓库、项目数据或设备注册记录 |
| 服务控制与回退 | `platform/` 和 `rollout/` 记录原部署的控制器和服务模板。`ops/` 依赖站点专用清单、运行代次和已验证的父版本 |

## 个人工作台从休眠恢复

从门户点击「进入个人工作台」。电脑和手机都沿用原来的登录、打开和配对流程。门户在个人工作台的 `POST /open` 处等待原实例就绪，然后向网关申请有效期为 60 秒的新票据。已登录用户同时打开时只唤醒一次，每个浏览器仍需单独通过会话检查和配对。旧报错页和旧的配对表单不会自动恢复。

控制器需支持 `idle-status`、`idle-wake` 和 `idle-release`。数据库需安装按 `team.workbench_routes` 核对个人空间的 `team.workbench_idle_transition`，并仅允许工作台进程使用专用数据库角色执行。休眠回执、原容器或挂载不匹配时停止操作。唤醒会使旧票据和租约失效。控制器确认原容器和双卷后，工作进程更新并回读运行实例标识，再解除启动保护。遇到未确认的启动或配对，保留记录并核对控制器与数据库，避免直接删除记录或新建工作台。

部署模板 `rollout/20-personal-wake.conf` 用于门户重启时工作台恰好处于休眠的情况。在执行 `ops/freeze` 之前，按目标机器替换占位路径，核对数据库就绪检查和 `refresh.mjs` 与基础服务一致。模板只适用于基础服务有这两条启动前命令、此前没有其他启动前覆盖的配置。启动时先核对版本，按需唤醒，再执行原有的运行实例校验。源码包中的 `ops/switch` 和 `ops/check` 会同时管理和核对这份配置与账号管理入口。休眠时长仍由原容器设置。

## 发布边界

本次源码导出不安装服务、不重新启动站点、不执行账号登记。`ops/switch` 只适合已准备并核对完整绑定的站点，不能在源码目录直接运行。历史试点的首装、回退和镜像材料位于 `team/release`、`team/guest` 和 `packaging`。操作前应确认目标版本、数据备份和审批范围。跨版本回退还应检查旧程序能否识别新的订阅选择和对话上下文边界。

## 验证范围

常规检查使用 [构建说明](BUILD.md) 的命令。用 `node --test lab/personal-wake.test.mjs` 可在本机验证并发唤醒、拒绝条件和等待期间的退出登录，不连接运行中的工作台。`native/test`、`tests/n1`、`tests/n4`、`tests/clients` 保留相应开发阶段的浏览器与项目交接用例。其启动器依赖原隔离实验目录、临时 PostgreSQL、浏览器与工作台程序，属于专用复现材料。不要以生产目录、真实设备记录或真实账号代替模拟输入。

## 公司订阅统计

从门户进入「公司管理后台 → 订阅统计」。这里只显示公司当前选用账号的订阅额度，普通成员直接在工作台选择模型。统计来自服务商的账号用量，可能包含同一账号在其他客户端的消耗，不能用来推算每位成员的费用。

页面使用原版 Orca 的用量窗口、分组和百分比显示规则。默认显示已用，可切换到剩余，时间按浏览器时区显示。Claude Code 从内置 `/usage` 读取，Codex 从 `account/rateLimits/read` 读取，Antigravity 从 `agy usage --json` 读取。每家独立加载，未返回的周期不会补成零。统计不发送对话，不购买或重置额度，也不改变消息发送时的额度保护。

进入页面时读取统计，正常结果在同一账号下缓存一分钟。可点击「刷新统计」，五秒内的重复操作复用同一次结果。切换账号后旧读数作废。停用、未登录和读取失败会分别提示。订阅账号的添加、切换、重命名与停用功能保留在统计下方。

## 工作台里的原版功能

个人工作台按上游 Orca 1.4.310 原样提供 RPC 方法，不再有团队白名单。Git 写操作、工作区和仓库管理、文件增删改与搜索、Rewind、附件、Bot 删除/头像/记忆/模板/事项、插件、技能、MCP、Webhooks、自动化和设置里的 AI Provider Accounts 都走上游代码。某项功能在服务器形态下不可用时，返回的是上游自己的提示，不是“Unavailable on this workbench”。

保留的团队边界只有三处：WebSocket 只接受门户签发的直连设备链接（`isDirectRuntimeLinkSocket`），中继和 Bot 共享 socket 仍被拒绝；`view` 路由仍关闭；每个成员一个容器，`/work`、`/state` 和会话、Bot 数据只在本人的卷里。因为别人连不进来，Bot 共享和访问授权的方法虽可调用，但同事无法通过门户打开别人的 Bot。

### 原生 CLI

Claude Code、Codex 和 agy 都用厂商原版 CLI，可用工具、读写文件、附件、技能和 TUI 终端模式。Codex 随服务器包提供（`/server/bin/codex` → `codex-native`）。Claude Code 和 agy 不随包提供：运维把原版二进制放进站点目录 `support/agent-cli/bin/`，控制器只读挂载到容器的 `/agent-cli`，并把 `/agent-cli/bin` 放在 `PATH` 最前。没有这个目录时，界面会按上游逻辑提示未安装。

成员在「设置 → AI Provider Accounts」用自己的账号登录。登录状态写在本人的 `/state/home`，别人看不到。公司管理后台的订阅管理保留不变，入口在工作台顶栏「管理后台」。

本地 Qwen4 35B 不再是 Codex 的默认模型，改成可选的 `qwen` 配置档：终端里运行 `codex --profile qwen`，或在 `~/.codex/config.toml` 写 `profile = "qwen"`。请求仍经 `/link/team-model.sock` 交给宿主机，不需要外网。

### 按需开放外网

容器默认 `--network=none`。开放步骤：

1. 建一个专用网络并关闭容器互通：`docker network create -o com.docker.network.bridge.enable_icc=false orca-team-egress`。控制器拒绝 `host`、`bridge` 和 `none`。
2. 在宿主机防火墙（`DOCKER-USER` 链）拒绝该网段访问宿主机和内网地址，只放行公网。否则容器能访问宿主机上监听的 PostgreSQL、门户内部端口和 Qwen 服务。这一步要 root，控制器不做。
3. 写 `conf/egress-network`（网络名）和 `conf/egress-members.json`（允许的 actor ID 列表），重启控制器服务。

之后每次唤醒或进入工作台，控制器按名单把容器接入或移出该网络，不重建容器。从名单删掉某人，下次进入时就断网。项目工作台始终不联网。浏览器、MCP、连接器、插件下载和厂商登录都需要外网。

`--container-memory` 和 `--container-pids` 可放宽默认的 1g 内存和 192 个进程，浏览器类 MCP 一般需要 2g 和 512 以上。

### 公司订阅凭据（可选，默认关闭）

默认不向任何成员容器发公司凭据。确需让某个成员用公司订阅时，运维在 `conf/company-env/<actor>.env` 写一行或几行 `KEY=VALUE`，只接受 `CLAUDE_CODE_OAUTH_TOKEN`、`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`CODEX_API_KEY`、`GEMINI_API_KEY`。控制器在容器启动前把它复制到该成员的 `~/.config/orca-team/company.env`（0600），启动脚本按行导出，不执行文件内容。删除源文件后，下次启动会删掉副本。

风险和处理：

- **成员能读到凭据。** 进程环境和这个文件对容器里的成员可见，开了外网就能带走。只给可信成员，按人发独立的凭据。
- **不要复制宿主机账号目录。** 公司后台用的 Claude/Codex 登录带会轮换的刷新令牌，多处同时使用会互相挤掉登录。只发长期令牌（如 `claude setup-token` 生成的 `CLAUDE_CODE_OAUTH_TOKEN`）或有额度上限的 API Key。
- **额度和审计。** 用量算在公司账号上，后台的统计分不清是谁用的。应在厂商侧给每把 Key 设上限。
- **撤销。** 删掉 `conf/company-env/<actor>.env` 只能阻止下次启动拿到凭据；已被复制走的令牌必须在厂商侧吊销。

### 上游不支持或本部署形态做不到的

- **Computer Use**：需要桌面会话（X11/AT-SPI 或 macOS 辅助功能）。容器里没有显示器，上游返回“Computer use isn't available on this host”。
- **内置浏览器面板**：依赖 Electron webview，Web 版和手机版没有。Agent 用的浏览器（agent-browser）需要 Chromium 和系统库，当前 Node bookworm 镜像不含，需另建镜像。
- **模拟器**：需要 Android SDK 和 KVM，容器没有。
- **更新器、CLI 自更新**：程序目录只读挂载，版本由团队发布，上游更新器无法写入。
- **语音听写、系统通知**：依赖桌面系统 API。
- **SSH、多机编排**：方法已开放，需外网和成员自己的密钥。连接其他 Orca 主机或中继仍被门户直连规则拒绝。

### 离线检查

在 `native` 目录运行 `bash test/units`：`test/member-runtime.py` 检查外网名单、凭据下发和防符号链接，`test/bot-routing.mjs` 检查项目文字面板的参数。`native/test/revision.mjs` 的 N3 场景改为检查原先被拒的方法现在由上游处理。隔离场景的运行步骤不变：备好 PostgreSQL、Playwright、Chromium 和本地容器镜像，执行 `bash test/isolated-prepare`、`python3 -IB test/combined.py` 和 `bash test/start`。勿在已部署的目录运行。
