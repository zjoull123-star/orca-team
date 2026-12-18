# Orca Team 部署与回退

本文适用于 Linux ARM64 的 R2 受管环境。若只需要从源码得到可核对的程序，完成[离线构建](BUILD.md)即可。以下部署操作会涉及身份、数据库、工作台和流量切换，需在目标站点的维护目录执行。

## 1. 确认发布范围

| 场景 | 操作 |
| --- | --- |
| 新机器，没有既有站点 | 先准备第 3 节的基础设施和登记材料。公开仓库没有从裸机一次装好完整 GBOS 的命令。 |
| 已有 R2，更换桌面、手机、Orcad 或模型适配器 | 按第 4 节把相互依赖的组件作为同一版切换。 |
| 仅切换门户，原工作台和控制器保持原版本 | 仅在站点符合第 5 节的父版本与模板要求时使用 `ops/switch`。 |
| 恢复丢失的数据 | 使用该站点一致的数据库、卷和私有状态备份。源码与依赖包不能还原成员记录和会话。 |

## 2. 验证并识别构建

在源码根目录运行。沿用构建时的 `OUT`，不要在已修改配置的部署副本中生成原版参考值。

```bash
set -euo pipefail
git rev-parse HEAD
python3 -IB scripts/check-build.py "$OUT" --snapshot
cat "$OUT/native/lab/program/orca/orcad/.version"
cat "$OUT/stage/dist/catalog.json"
```

记录 Git 提交、Orcad 版本和目录中的完整 Web 摘要。同一 Orcad 版本可能对应不同的前端构建。归档这三个值和站点专用文件清单，切换时一起验证。

| 构建目录下的路径 | 用途与配套要求 |
| --- | --- |
| `src/`、`stage/edge/`、`stage/dist/` | 门户、账号页面、用量与模型发现、工作台边缘服务和桌面及手机静态文件。保留相对路径及整个 Web 摘要目录。 |
| `native/account-runtime/` | 账号服务、工作进程和原生模块。与门户一起发布，独立保存账号状态。 |
| `native/lab/program/orca/` | 个人工作台的 Orcad、启动器和 `bin/` 中的模型适配器，对应个人站点的 `support/server/`。保留执行位。 |
| `native/lab/program/`、`team/program/`、`team/web03/` | 个人运行程序、团队项目服务与项目 Web。两者有各自的版本与部署根目录。 |
| `native/upstream/out/cli/` | 本版 Orca CLI。Claude Code、Codex 和 agy 的厂商程序仍需在主机单独安装。 |
| `profiles/base/program/` | 用于比对的项目父版本，不能覆盖当前项目程序。 |

保留原始构建目录。只把目标所需的程序复制到独立的候选目录。不要把整个构建目录作为 Web 根目录，里面有依赖缓存、测试数据和构建工作区。

## 3. 新站必须另外提供的材料

1. **主机与运行环境**。准备运行用户、用户级 systemd、PostgreSQL、容器运行环境、锁定的镜像、工作台控制器和独立卷。按[存储说明](../team/release/STORAGE.md)核对卷池。使用云端工具时，在运行用户环境准备 `.local/bin/claude`、`.npm-global/bin/codex`、`.local/bin/agy` 和 Claude 用量查询所需的 tmux。通过公司后台管理登录。
2. **数据库与站点**。按[项目首装说明](../team/release/FIRST-INSTALL.md)准备独立发布包、物料和数据库，核对[项目配置](../team/release/CONFIGURATION.md)。该流程只覆盖相应项目发布包。个人站点另需个人数据库、原生运行目录和设备绑定。没有旧工作台的新站须通过控制器完成初始登记，不能复制其他站点的代次或挂载标识。
3. **门户与身份**。在个人站点工作目录提供 `conf/site.json`、`conf/gbos-host`、`conf/gbos-aud`、`conf/org`、`conf/actor` 和 `conf/directory-binding.json`。配置 Access、DNS、TLS、入口代理和工作台域名。核对 [gbos.mjs](../src/gbos.mjs) 中的身份与路径读取，以及 [入口检查](../platform/site/checks/entry.py) 中的示例域名。
4. **版本与私有状态**。门户程序目录下的 `state/` 保存父版本、项目路径、成员名单、身份摘要及账号目录。按[预检脚本](../ops/preflight)和[冻结脚本](../ops/freeze)核对与父版本的对应关系。工作台注册、控制器套接字和项目数据库不属于 Git。运行用户的私有目录使用 0700，私有数据文件使用 0600。保留程序执行权限。
5. **服务配置**。在仓库外按目标路径配置[基础服务](../platform/site/units)、[休眠唤醒](../rollout/20-personal-wake.conf)和[门户入口](../rollout/80-accounts.conf)。区分 systemd 工作目录和程序目录。核对 `/home/orca`、`EXAMPLE`、`example.invalid` 及固定摘要的用途。已有其他启动前检查时须合并保留。数据库就绪后按需唤醒，再读取运行代次。详见[自动唤醒](OPERATIONS.md)。

缺少镜像、站点登记、父版本清单或恢复材料时，应停在构建交付阶段。不要用空文件、虚构摘要或其他团队的配置绕过校验。

## 4. 已有站点的配套升级

下面是操作顺序。站点控制器和真实挂载路径由部署环境提供。

1. 固定上一版程序、Web、配置、服务覆盖文件及其摘要。备份数据库、工作台卷、订阅状态和设备绑定。记录当前运行代次和 Bot 设置，以便切换后比对。
2. 在新目录组装候选版本，生成站点专用清单。分别核对项目与个人工作台。确认没有运行中或排队的请求，也没有尚未完成的发布、写入或恢复操作。
3. 暂停入口接收写入并再次检查空闲状态。若要更换个人工作台挂载的程序，通过站点控制器依次停用相关服务和原实例。保留原容器、注册信息和数据卷，避免两个实例同时写入。
4. 切换服务器程序、适配器、对应 Web 目录和门户启动配置。先恢复存储和控制器，再启动原工作台。核对实际挂载、设备绑定、程序版本和可写实例数量。最后启动门户并检查入口，确认后恢复流量。
5. 数据库结构变化需另做迁移和恢复计划。此流程不会自动迁移旧库。若检查失败，按第 6 节回退。

## 5. 仅切换门户时的脚本

[ops/switch](../ops/switch) 只切换用户级门户服务和两份配置，不安装镜像、挂载新 Orcad 或迁移数据库。脚本要求已登记的父站点、匹配的启动前命令和准确的路径。原始 [ops/check](../ops/check) 还按试点的两个成员和一个就绪个人运行实例核对。不同拓扑需按实际部署生成相应检查。

仅在确认上述条件后，将 `PACKAGE` 设为已经准备好 `state/`、`proof/` 和 `rollout/` 的私有候选目录。首次冻结时运行以下命令。已冻结版本只运行预检，不能覆盖原清单。

```bash
cd "${PACKAGE:?请指定已配置的候选目录}"
bash ops/freeze
bash ops/preflight
```

维护窗口内，确认当前入口仍指向父版本，再执行切换。该命令可能中断已有连接。

```bash
bash ops/switch next
bash ops/check local
```

## 6. 验证与回退

在配置完成的个人站点目录核对服务和外部访问边界。示例单元名与仓库模板一致。

```bash
cd "${SITE:?请指定个人站点工作目录}"
systemctl --user is-active orca-r2-test-store.service orca-r2-test-engine.service orca-r2-test-site.service
python3 -IB checks/entry.py external
```

- 使用原版 Access 配置时，未登录访问门户应跳转登录，直接访问受限工作台应被拒绝。检查原工作台、设备和 Bot 设置是否保留。
- 管理员能打开订阅统计，普通成员无法读取管理页或统计接口。确认电脑和手机读取同一 Bot 的模型和强度。验证目录及额度无需发送真实聊天。
- **仅入口切换**失败时，先确认脚本是否已自动恢复。若新版仍在运行且确需回退，在同一个候选目录运行 `bash ops/switch prior`，然后在原父版本目录运行 `bash ops/check local`。
- **配套升级**失败时，先停止新入口与相关写入，成套恢复上一版服务程序、适配器、Web 和启动配置。确认数据兼容后，按第 4 节的启动顺序恢复。数据不兼容时先按[恢复说明](../team/release/RECOVERY.md)处理，避免用旧程序写入新结构。
