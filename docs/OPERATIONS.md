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

个人工作台按上游 Orca 1.4.310 原样提供 RPC 方法，不再有团队白名单。Git 写操作、工作区和仓库管理、文件增删改与搜索、Rewind、附件、Bot 删除/头像/记忆/模板/事项、插件、技能、MCP、Webhooks、自动化都走上游代码。设置里的 AI Provider Accounts 改为指向公司管理后台（见下文「公司账号」）。某项功能在服务器形态下不可用时，返回的是上游自己的提示，不是“Unavailable on this workbench”。

保留的团队边界只有三处：WebSocket 只接受门户签发的直连设备链接（`isDirectRuntimeLinkSocket`），中继和 Bot 共享 socket 仍被拒绝；`view` 路由仍关闭；每个成员一个容器，`/work`、`/state` 和会话、Bot 数据只在本人的卷里。因为别人连不进来，Bot 共享和访问授权的方法虽可调用，但同事无法通过门户打开别人的 Bot。

### 原生 CLI

Claude Code、Codex 和 agy 都用厂商原版 CLI，可用工具、读写文件、附件、技能和 TUI 终端模式。Codex 随服务器包提供（`/server/bin/codex` → `codex-native`）。以下厂商二进制不随包提供，需要运维放置：

手机端在浏览器里运行 Expo 的 Web 版本，页面通过 `native.media.*` 向宿主请求选择和读取照片、文件。原生 App 由 Expo 选择器提供这些动作；浏览器里改由团队适配层 [native24/media.ts](../native/source/native24/media.ts) 提供：用 `<input type=file>` 选文件，再交给上游的 `createNativeMediaVerbServer` 和 `MediaHandleRegistry` 处理，大小限制、分块读取和释放都沿用上游逻辑。旧版适配层拒绝全部原生动作，所以手机上点「照片」提示「添加失败」，点「文件」提示「无法附加该文件」。

iOS Safari 只在处理用户这一下点击的同一任务里打开文件选择器。上游的「添加到消息」面板为了适配原生 iOS（选择器不能叠在 Modal 上），会等面板关闭动画结束后才去选照片或文件，在浏览器里这时已晚了约 360 毫秒，Safari 会静默忽略，左下角按钮一直转圈。现在网页版在点「照片」「文件」时立即打开选择器，原生 App 仍按上游等面板关闭。如果用户取消、浏览器没有报告结果，或选择器根本没打开，只要页面重新获得焦点或再被点一下，1.5 秒后这次选择就按取消结束。更新 Web 版本后，已经打开的页面要刷新一次才会加载新代码。

- `claude`、`agy`：放进站点的 `support/server/bin/`（容器内为 `/server/bin`，已在 `PATH` 上），换版本时不用重建容器。也可以放在 `support/agent-cli/bin/`，由控制器只读挂载到 `/agent-cli`，并放在 `PATH` 最前。新增这个挂载要重建容器。
- `codex-code-mode-host`：Codex 0.178 的工具（shell、读文件）依赖它，要放在 `codex-native` 旁边。取自同版本 `@openai/codex-linux-arm64` 包的 `vendor/aarch64-unknown-linux-musl/bin/`。缺少时 Codex 会报 “shell tool failed to start”。

没有放置这些文件时，界面按上游逻辑提示未安装。

三家 CLI 默认用公司账号，成员不需要自己登录，见下文「公司账号」。

本地 Qwen4 35B 不再是 Codex 的默认模型，改成可选的 `qwen` 配置档：终端里运行 `codex --profile qwen`，或在 `~/.codex/config.toml` 写 `profile = "qwen"`。请求仍经 `/link/team-model.sock` 交给宿主机，不需要外网。这条中转接受文字和图片（`input_image`），单个请求上限 32 MiB，图片由 Qwen 直接识别，其他内容类型仍会被拒绝。

### 按需开放外网

容器默认 `--network=none`。开放步骤：

1. 建一个专用网络，关闭容器互通，并固定网桥名：`docker network create -o com.docker.network.bridge.enable_icc=false -o com.docker.network.bridge.name=orca-egress0 --subnet 172.30.250.0/24 orca-team-egress`。控制器拒绝 `host`、`bridge` 和 `none`。
2. 用 root 安装防火墙（[platform/site/egress-firewall](../platform/site/egress-firewall) 和 [orca-team-egress-firewall.service](../platform/site/orca-team-egress-firewall.service)）。没有这一步，容器能访问宿主机上的 SSH、PostgreSQL、门户内部端口、Qwen 服务以及局域网：
   ```bash
   sudo install -m 0755 platform/site/egress-firewall /usr/local/sbin/orca-team-egress-firewall
   sudo install -m 0644 platform/site/orca-team-egress-firewall.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now orca-team-egress-firewall
   ```
   规则在 `DOCKER-USER` 里丢弃该网桥发往私有、局域网、CGNAT/tailnet、链路本地和组播地址的包，并拒绝任何发往成员容器的新连接。`INPUT` 链里丢弃该网桥发往宿主机本身的包，唯一例外是成员外网代理 `172.30.250.1:3128` 的新连接（见第 4 步）。`OUTPUT` 链里的 `ORCA-EGRESS-PROXY-OUT` 只约束 `orca-egress-proxy` 用户：除本机 DNS（127.0.0.53:53）外，它发往上述私有地址的连接一律拒绝。systemd 单元在开机时、Docker 启动之后重新加载规则。撤销方法：`sudo systemctl disable --now orca-team-egress-firewall`。
3. 写 `conf/egress-network`（网络名）和 `conf/egress-members.json`（允许的 actor ID 列表），重启控制器服务。
4. 成员外网代理（可选，测试站已装）。宿主机代理（mihomo，`127.0.0.1:7890`）对私有地址直连，不能直接开放给容器。另起一个只听网桥地址的 mihomo 实例（[egress-proxy.yaml](../platform/site/egress-proxy.yaml)、[orca-team-egress-proxy.service](../platform/site/orca-team-egress-proxy.service)），以 `orca-egress-proxy` 用户运行：
   ```bash
   sudo useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin orca-egress-proxy
   sudo install -d -m 0755 /etc/orca-team-egress-proxy
   sudo install -m 0644 platform/site/egress-proxy.yaml /etc/orca-team-egress-proxy/config.yaml
   sudo install -m 0644 platform/site/orca-team-egress-proxy.service /etc/systemd/system/
   sudo /usr/local/sbin/orca-team-egress-firewall apply   # 用户存在后才会加 OUTPUT 规则
   sudo systemctl daemon-reload && sudo systemctl enable --now orca-team-egress-proxy
   ```
   - 只监听 `172.30.250.1:3128`（HTTP 代理，无 SOCKS、无控制端口），只接受 172.30.250.0/24 的来源，不对局域网开放。
   - 出口节点从 `/etc/mihomo/config.yaml` 的 `proxies` 读取（`SAFE_PATHS=/etc/mihomo`），不复制凭据；大陆地址直连，其余走该节点。
   - 先解析域名再匹配规则，目的地为 127/8、10/8、172.16/12、192.168/16、100.64/10、169.254/16 等私有地址的请求直接拒绝，指向私有地址的域名同样被拒（包括 tailnet 名称）。即便域名在拨号时被重新解析成私有地址，内核里的 `ORCA-EGRESS-PROXY-OUT` 也会拒绝。
   - 另外静默丢弃（`REJECT-DROP`）发往 `oauth2.googleapis.com`、`www.googleapis.com`、`play.googleapis.com` 的连接。agy 在后台用占位令牌访问它们，拿到 401 后刷新失败会丢掉会话，连带公司账号代理也失败；直接拒绝连接时 agy 会把它当作致命错误。开代理之前这些地址本来就连不上，表现为超时，静默丢弃让 agy 看到同样的超时。因此 agy 启动后要等这次超时，约 1 分钟才开始回复（直连时更久）。
   - 依赖防火墙单元（`Requires=`），防火墙停了代理也停。
   - 成员容器由 `personal-start.sh` 设置 `HTTP_PROXY`/`HTTPS_PROXY`（大小写两套）为 `http://172.30.250.1:3128`，`NO_PROXY=127.0.0.1,localhost,::1`。三家模型的公司账号中转（`127.0.0.1:6790`）、Qwen 中转和工作台自身都走回环，不经代理。每次启动或唤醒都由启动脚本重新设置。未开外网的成员没有网络，这些变量不起作用。容器环境里设 `ORCA_TEAM_EGRESS_PROXY=`（空）可关闭，设成其他地址可改用别的代理。
   - 撤销：`sudo systemctl disable --now orca-team-egress-proxy`，再把旧版防火墙脚本装回去并 `apply`（或保留新脚本，只是 3128 上不再有服务）。启动脚本里的变量可以留着：代理不在时，经代理的请求立即失败，不影响三家模型。

成员容器默认直连外网，宿主机只能经代理访问的站点（如 api.anthropic.com）直连访问不到；工具读取 `HTTPS_PROXY` 后经第 4 步的成员外网代理访问。宿主机自己的代理端口（127.0.0.1:7890）对容器仍不可达。三家云端模型不受影响，因为它们走 `/link` 下的公司账号代理，不需要外网。

之后每次唤醒或进入工作台，控制器按名单把容器接入或移出该网络，不重建容器。从名单删掉某人，下次进入时就断网。项目工作台始终不联网。不开外网时，三家云端模型、本地 Qwen、文件、Git 本地操作和终端仍可用。需要联网的功能不可用，包括 MCP 和连接器、插件与技能下载、`git push/pull` 到远端、`npm`/`pip` 安装、浏览器工具、Webhooks 和 SSH。

`--container-memory` 和 `--container-pids` 可调整默认的 1g 内存和 1024 个进程。进程上限原为 192：一个 Codex 聊天约占 60 个进程，同时开两三个就会报 `Resource temporarily unavailable (os error 11)`，同时开三个时实测峰值约 350。测试站在 `conf/container-pids` 写入 `1024`，控制器启动时把它作为 `--container-pids` 传入。已运行的容器用 `docker update --pids-limit 1024 <容器>` 在线生效，不用重建。

### 公司账号（默认）

成员工作台里的原生 Claude Code、Codex 和 agy 默认使用公司管理后台「订阅账号」为每家服务选定的公司账号。凭据只在宿主机，容器里只有占位值：

1. 门户进程（`src/gbos.mjs`）在 `state/native/links/<代次>/team-provider.sock` 上运行代理（`src/provider-proxy.mjs`），容器里是 `/link/team-provider.sock`。
2. 容器启动脚本运行 `/server/bin/provider.mjs`，在容器自己的 `127.0.0.1:6790` 上把连接原样转给这个套接字，并设置：
   - Claude：`ANTHROPIC_BASE_URL=…/anthropic`、`ANTHROPIC_AUTH_TOKEN=orca-company-placeholder`；
   - agy：`CLOUD_CODE_URL=…/google`、`AICODE_ENDPOINT_URL=…/aicode`，并在 `~/.gemini/antigravity-cli/` 写入占位登录文件；
   - Codex：`/server/bin/codex` 默认用 `company` provider（`…/openai`），密钥为占位值。成员传 `-c model_provider=…` 或 `--profile qwen` 时以成员参数为准。
3. 代理每次请求都按 `accounts.route()` 取当前选定的账号，读取该账号的登录文件，替换为真实的访问令牌后转发给厂商：Anthropic API、ChatGPT Codex 后端、Google Cloud Code 和 aicode。管理员在后台切换账号后，从下一次请求起生效。
4. 访问令牌快到期或厂商返回 401 时，宿主机在该账号的配置目录运行一次厂商 CLI 的用量读取（Claude `/usage`、Codex `account/rateLimits/read`、`agy usage --json`），由 CLI 自己刷新登录，然后重试一次。刷新令牌不离开宿主机。
5. agy 自己按会话选令牌存储：SSH 会话里用文件（`~/.gemini/antigravity-cli/antigravity-oauth-token-unified`），否则用桌面密钥环。代理读的是文件。宿主机刷新经 `systemd-run --user` 运行，不是 SSH 会话，所以 [src/selection.mjs](../src/selection.mjs) 给后台管理的所有 agy 账号（包括宿主机默认账号）都设 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`，刷新后的令牌始终写回文件。密钥环里的旧版 agy 登录属于另一个 OAuth 客户端，不能转成文件登录，需要在后台重新登录一次（见下）。

用量算在公司账号上，后台订阅统计读的是厂商的账号用量窗口，所以工作台里的用量会计入统计。但统计分不清是哪位成员用的。

门户服务需要能访问厂商。服务环境里没有代理变量时，在门户的 systemd 覆盖里给 `gbos.mjs` 加 `HTTPS_PROXY`/`NO_PROXY`。代理通过 `https.Agent({proxyEnv})` 读取这些变量。

代理只放行 CLI 用到的路径。其余路径返回 403，例如 Anthropic 用 OAuth 登录换取长期 API Key 的接口。

剩余风险：

- 成员拿不到令牌，但只要工作台在运行，就能经代理以公司账号调用这些接口。额度由公司账号承担，可能挤占项目面板的额度，文字面板的额度保护也不覆盖这条路径。
- 后台把某家服务设为停用或未登录时，代理返回 428，CLI 会报认证失败。agy 出现 428 时，在「公司管理后台 → 订阅管理 → agy · Google Antigravity」点「＋ 添加账号」或该账号的「重新登录」，在 Google 授权后粘贴授权码，点「完成登录」，再把它选为当前账号。这条原版登录流程使用文件存储，之后刷新不会再丢。
- 设置里的「AI Provider Accounts」在团队工作台中只显示公司后台入口，不提供个人账号。成员若在开了外网后自行 `codex login` 或 `claude /login`，Codex 和 Claude 仍按上面的环境变量走公司账号。只有显式改用其他 provider 才会用个人登录。

### 上游不支持或本部署形态做不到的

- **Computer Use**：需要桌面会话（X11/AT-SPI 或 macOS 辅助功能）。容器里没有显示器，上游返回“Computer use isn't available on this host”。
- **内置浏览器面板**：依赖 Electron webview，Web 版和手机版没有。Agent 用的浏览器（agent-browser）需要 Chromium 和系统库，当前 Node bookworm 镜像不含，需另建镜像。
- **模拟器**：需要 Android SDK 和 KVM，容器没有。
- **更新器、CLI 自更新**：程序目录只读挂载，版本由团队发布，上游更新器无法写入。
- **语音听写、系统通知**：依赖桌面系统 API。
- **SSH、多机编排**：方法已开放，需外网和成员自己的密钥。连接其他 Orca 主机或中继仍被门户直连规则拒绝。

### 离线检查

在 `native` 目录运行 `bash test/units`：`test/member-runtime.py` 检查外网名单，`lab/provider-proxy.test.mjs` 检查公司账号代理的注入、路径限制和 401 刷新，`lab/selection.test.mjs` 检查后台管理的 agy 账号固定使用文件存储，`test/bot-routing.mjs` 检查项目文字面板的参数。`native/test/revision.mjs` 的 N3 场景改为检查原先被拒的方法现在由上游处理。隔离场景的运行步骤不变：备好 PostgreSQL、Playwright、Chromium 和本地容器镜像，执行 `bash test/isolated-prepare`、`python3 -IB test/combined.py` 和 `bash test/start`。勿在已部署的目录运行。
