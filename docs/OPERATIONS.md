# 运行与配置

## 从哪里读代码

| 用户动作 | 服务端路径 |
| --- | --- |
| 从门户进入个人工作台 | `src/gbos.mjs` → `stage/edge` → 个人工作台网关和 Orcad |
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

## 发布边界

本次源码导出不安装服务、不重新启动站点、不执行账号登记。`ops/switch` 只适合已准备并核对完整绑定的站点，不能在源码目录直接运行。历史试点的首装、回退和镜像材料位于 `team/release`、`team/guest` 和 `packaging`。操作前应确认目标版本、数据备份和审批范围。跨版本回退还应检查旧程序能否识别新的订阅选择和对话上下文边界。

## 验证范围

常规检查使用 [构建说明](BUILD.md) 的命令。`lab/` 仅用于合成账号和启动参数检查。`native/test`、`tests/n1`、`tests/n4`、`tests/clients` 保留相应开发阶段的浏览器与项目交接用例。其启动器依赖原隔离实验目录、临时 PostgreSQL、浏览器与工作台程序，属于专用复现材料。不要以生产目录、真实设备记录或真实账号代替模拟输入。
