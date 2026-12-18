# Team 可选设备关系补丁候选

构建标识 `orca-team-device-link-v1.4.310-21a0efea`。同一固定标签 `v1.4.310` 用于构建 ARM64 服务、CLI 和 Web。原生兼容版本号沿上游保留，待批身份和成品摘要见本包的 `upstream.lock.json`。工作台镜像包含新程序的完整文件树，沿用冻结的基础系统层。PG 镜像和回退参考物料沿用原摘要。

原生 PTY、provider-exec、terminal-host、journal-file-lock 采用同标签官方归档中未被可选补丁改动的组件，按官方归档与逐件摘要校验。工作台使用新构建的 Orcad、CLI 和 Web。运营环境未签批，02／05 保持部分。原生设备直接派生、官方浏览器及同卷重开行为仍待通过目标环境验收。

首装迁移末尾追加 `workbench-device-link.sql`。使用既有数据时由经批准的维护路径处理迁移和撤权复核。工作台维护沿用五项整改的私有输入与围栏约束。
