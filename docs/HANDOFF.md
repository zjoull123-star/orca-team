# 交接：当前状态

更新于 2026-12-19。本文说明 GBOS 测试站（gbos.aeroxspace.com）当前部署了什么、怎么回退，以及还要负责人确认的事。操作细节见[运行说明](OPERATIONS.md)。

## 一览

| 项目 | 状态 | 合并提交 |
| --- | --- | --- |
| 原版 Orca 全部功能 | 已开放 | PR #1 `d37940ca` |
| 三家原生 CLI 使用公司管理后台账号 | 已上线，凭据只在宿主机 | PR #1 `d37940ca`、PR #4 `425e2edd` |
| 成员外网与防火墙 | 已上线，按成员开放 | PR #2 `ef2d98ef` |
| 宿主机代理端口（成员外网代理） | 已上线，`172.30.250.1:3128` | PR #3 `28ef6a33`、PR #4 `425e2edd` |
| 手机和电脑添加照片、文件（工作区聊天和 Bot） | 已上线 | PR #6 `5ca675be` |
| 成员容器进程上限 192 → 1024 | 已上线 | PR #6 `5ca675be` |
| iPhone Safari 点照片/文件后一直转圈 | 已修复 | PR #7 |
| 本人门户登录、后台切换账号、agy 重新登录 | **待负责人操作** | — |

## 1. 原版功能

成员工作台使用上游 Orca 的全部方法，原先的 RPC 白名单已去掉。Claude Code、Codex、Antigravity（agy）都以厂商原版 CLI 运行，支持工具、读写文件、附件、技能和 TUI 终端模式。本地 Qwen 改为 Codex 的 `qwen` 配置档。

容器形态做不到的功能有：Computer Use、内置浏览器面板、模拟器、更新器、语音听写和系统通知。清单见[运行说明 → 上游不支持或本部署形态做不到的](OPERATIONS.md#上游不支持或本部署形态做不到的)。

## 2. 公司账号

宿主侧代理按请求注入凭据，容器里只有占位值。

- 门户进程运行 [src/provider-proxy.mjs](../src/provider-proxy.mjs)，监听每位成员代次目录里的 `team-provider.sock`，容器内为 `/link/team-provider.sock`。
- 容器内 `127.0.0.1:6790` 把连接原样转给这个套接字。Claude、Codex、agy 都把它当作厂商地址，令牌是占位值。
- 每次请求，代理都取公司管理后台当前选定的账号，读取该账号的登录文件，换上真实访问令牌后转发。令牌快到期或厂商返回 401 时，宿主机运行一次厂商 CLI 的用量读取，由 CLI 自己刷新令牌。刷新令牌不离开宿主机。
- **agy 令牌存储**（PR #4）：agy 在 SSH 会话里把令牌存进文件，否则存进桌面密钥环。宿主机刷新令牌时不在 SSH 会话里，新令牌曾因此进了密钥环，导致代理读不到，agy 返回 428。现在后台管理的所有 agy 账号都固定使用文件存储（`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`）。
- 成员卷里扫描不到任何真实令牌。

## 3. 成员外网与防火墙

- **网络**：Docker 网络 `orca-team-egress`，网桥 `orca-egress0`，网段 172.30.250.0/24，关闭容器互通。名单写在站点的 `conf/egress-network` 和 `conf/egress-members.json`。控制器在每次启动或唤醒时把容器接入或移出这个网络。项目工作台始终不联网。
- **防火墙**：`/usr/local/sbin/orca-team-egress-firewall`（仓库 [platform/site/egress-firewall](../platform/site/egress-firewall)），由 `orca-team-egress-firewall.service` 开机加载。规则如下：
  - 发往成员容器的新连接一律拒绝。
  - 从该网桥发往私有、局域网、tailnet、链路本地和组播地址的包一律丢弃。
  - 网桥发往宿主机本身的包只放行到 `172.30.250.1:3128` 的新连接。
  - 代理进程自己发起的连接只能到公网和本机 DNS。

## 4. 宿主机代理端口

宿主机原有代理（root 运行的 mihomo，`127.0.0.1:7890`）对私有地址直连，所以没有开放给容器，而是另起了一个成员专用代理：

- **服务**：`orca-team-egress-proxy.service`，以 `orca-egress-proxy` 用户运行，配置为 `/etc/orca-team-egress-proxy/config.yaml`（仓库 [platform/site/egress-proxy.yaml](../platform/site/egress-proxy.yaml)）。
- **监听**：只听 `172.30.250.1:3128`，只接受网桥网段的来源，没有对局域网开放。
- **出口**：节点从宿主机原配置读取，不复制凭据。
- **拒绝的目的地**：私有和内网地址一律拒绝，解析到这类地址的域名也拒绝。agy 后台访问的三个 Google 身份地址静默丢弃（见运行说明）。
- **容器环境**：成员容器的启动脚本设置 `HTTP(S)_PROXY=http://172.30.250.1:3128` 和 `NO_PROXY=127.0.0.1,localhost,::1`。三家模型的公司账号调用、Qwen 中转和工作台本身都走回环，不经代理。

实测结果：

- 经代理：api.anthropic.com 返回 405，说明已到达，直连时是 403；GitHub 返回 200。
- 经代理访问宿主机、192.168.x、10.100.x、tailnet、169.254.169.254 和解析到内网的域名，全部被拒绝。
- 容器之间仍互相连不上。

## 5. 测试站当前版本

| 项目 | 值 |
| --- | --- |
| Orcad | `0.1.0+46192504300e` |
| Web 摘要 | `65d3aa5cb29c29d0e670f3075d0f440261970a7b0535ada3f0caef4ef7c53671`（[发布参考清单](../build/release-reference.json)），放在原目录 `stage/dist-company-9ee6c89cb8ec` 下 |
| 切换包 | `/home/ericesan/.ot-company.0mX1839p`（`ops/switch`，当前为 next） |
| 门户代码 | `~/.ot-accounts.BSBDjPbb/src-company-9ee6c89cb8ec` |
| 站点 | `~/.ot28-jCiXfb55`，成员容器 `e0e8e9be318d`（未重建） |
| 宿主机服务 | `orca-team-egress-firewall`、`orca-team-egress-proxy`（均已 enable） |
| 部署时的 main | `425e2edd` |

2026-12-19 在测试站上就地更新了两个文件：

- `personal-start.sh`（代理变量）。它的哈希固定值已按原校验链同步更新：`SHA256.json` → `controller.py` → `checks/site.sha256` → 切换包 `rollout/SHA256SUMS`。三个 preflight 都通过。
- 门户的 `selection.mjs`（agy 文件存储）。

同日附件修复（PR #6）又就地更新了下列内容，校验链同上，三个 preflight 和 `ops/verify.py next` 都通过：

- **Web 版本**：`9ee6c89c…` 换成 `fc8011f8…`。手机端能选照片和文件，电脑端顶栏改为「Orca Team」，去掉了「云端仅支持文字对话」的过时提示。之后重启了 `orca-r2-test-site`。
- **进程上限**：`personal-local.py` 默认值 1024，新增 `conf/container-pids`（1024），`controller.py` 读取它。`docker update --pids-limit 1024 e0e8e9be318d` 已在线生效，容器没有重建。
- **Qwen 中转**：`support/relay.py`、`respond.py`、`controller.py` 和 `support/server/bin/native.mjs` 接受图片，请求上限从 1 MiB 提到 32 MiB。之前 Bot 收到照片时，中转会以退出码 6 拒绝，报 503。之后重启了 `orca-r2-test-engine`。

随后 iPhone Safari 修复（PR #7）把 Web 版本 `fc8011f8…` 换成 `65d3aa5c…`，只改了手机端包，之后重启了 `orca-r2-test-site`。已经打开的页面要刷新一次。

## 6. 回退方法

| 回退什么 | 做法 |
| --- | --- |
| 整个版本回到 239667d6 时期 | 维护窗口执行 `bash /home/ericesan/.ot-company.0mX1839p/ops/switch prior prepare`，再执行 `ops/switch prior`。切回新版用 `ops/switch next`。 |
| 只关成员外网代理 | `sudo systemctl disable --now orca-team-egress-proxy`。容器回到直连外网，三家模型不受影响。 |
| 撤销代理与新防火墙规则 | 先用新脚本执行 `remove`。再装回 `/root/orca-team-egress-firewall.before-proxy` 并执行 `apply`。最后删除代理单元、`/etc/orca-team-egress-proxy`、`/var/lib/orca-team-egress-proxy` 和 `orca-egress-proxy` 用户。 |
| 恢复旧启动脚本和固定值 | 把 `.ot-company.0mX1839p/rollback/egress-proxy-before/` 下的文件按绝对路径拷回，运行 `ops/preflight`，再重启 `orca-r2-test-engine`。 |
| 撤销 agy 文件存储修复 | 把 `.ot-company.0mX1839p/rollback/agy-file-store-before/` 下的 `selection.mjs` 和 `rollout/SHA256SUMS` 按绝对路径拷回。 |
| 完全关闭外网 | 删掉 `conf/egress-network` 和 `conf/egress-members.json`，重启 `orca-r2-test-engine`，然后 `sudo systemctl disable --now orca-team-egress-firewall`。 |
| 撤销 iPhone Safari 修复 | 删掉 `stage/dist-company-9ee6c89cb8ec/65d3aa5c…`，把 `.ot-company.0mX1839p/rollback/web-before-ios/` 下的 `fc8011f8…` 目录和 `catalog.json` 移回 `stage/dist-company-9ee6c89cb8ec/`，`SHA256SUMS` 拷回 `rollout/`，运行 `ops/preflight`，再重启 `orca-r2-test-site`。要继续撤销到更早版本，先做这一步。 |
| 撤销附件修复的 Web 版本 | 删掉 `stage/dist-company-9ee6c89cb8ec/fc8011f8…`，把 `.ot-company.0mX1839p/rollback/web-before/` 下的 `9ee6c89c…` 目录和 `catalog.json` 移回 `stage/dist-company-9ee6c89cb8ec/`，`SHA256SUMS` 拷回 `rollout/`，运行 `ops/preflight`，再重启 `orca-r2-test-site`。 |
| 撤销 Qwen 图片中转 | 把 `.ot-company.0mX1839p/rollback/image-before/` 下的文件按绝对路径拷回，运行 `ops/preflight`，再重启 `orca-r2-test-engine`。 |
| 进程上限退回 192 | 把 `.ot-company.0mX1839p/rollback/pids-before/` 下的文件按绝对路径拷回，删掉 `conf/container-pids`，执行 `docker update --pids-limit 192 e0e8e9be318d`，运行 `ops/preflight`，再重启 `orca-r2-test-engine`。这三项改过同一组校验文件（`checks/site.sha256`、`rollout/SHA256SUMS` 等），备份按上线顺序（进程上限 → Qwen 图片中转 → Web 版本）各存一份上线前的状态。全部撤销时按相反顺序依次执行：Web 版本 → Qwen 图片中转 → 进程上限。单独撤销较早的一项会让较晚一项的校验失败。 |
| 仓库 | 按需 revert PR #7、PR #6 `5ca675be`、PR #4 `425e2edd`、#3 `28ef6a33`、#2 `ef2d98ef`。 |

## 7. 待负责人确认

1. **本人门户登录**：用本人的 Cloudflare Access 账号登录 gbos.aeroxspace.com，进入个人工作台。确认以下几点：
   - 界面能打开。
   - 「设置 → AI Provider Accounts」显示公司后台入口。
   - 新建的 Claude、Codex、Antigravity 聊天能正常回复。

   这一步需要邮箱验证码，开发方无法代做。
2. **后台切换账号**：在公司管理后台切换一次账号，确认下一条消息用的是新账号，订阅统计也随之变化。代码按请求读取当前账号，但这一项还没有实测。
3. **agy 重新登录（必须）**：宿主机密钥环里现存的是 agy 旧版登录，属于另一个 OAuth 客户端，文件存储不能用它刷新令牌。当前用的是 2026-12-19 08:29 到期的临时令牌，到期后 agy 会再次返回 428。

   操作路径：「公司管理后台 → 订阅管理 → agy · Google Antigravity」，点「＋ 添加账号」或该账号的「重新登录」，在 Google 授权后粘贴授权码，点「完成登录」，再把它选为当前账号。之后刷新会一直写回文件。
4. **sudo 密码**：部署过程中 sudo 密码出现在会话命令记录里，它是经标准输入传入的，没有写进任何文件、提交或 PR。建议更换。

## 8. 已知风险

- 成员拿不到令牌，但工作台运行期间可以经代理以公司账号调用模型。额度算在公司账号上，后台分不出是哪位成员用的。
- agy 启动时要等那次被静默丢弃的 Google 身份请求超时，约 1 分钟才开始回复。直连时等得更久。
- 用 `docker exec` 直接进容器时，拿不到启动脚本设置的代理变量。成员在工作台终端和聊天里会继承这些变量。
