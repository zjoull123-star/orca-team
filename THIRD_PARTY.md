# 来源与许可

- [Orca](https://github.com/stablyai/orca) v1.4.310，提交 `7c936cc5dd3f0223d0841aba906aa9f738243b04`。构建所需的源码与资源保留在 [native/upstream](native/upstream)，其中含团队适配。上游的 MIT 许可及 Lovecast Inc. 版权声明见 [LICENSE](native/upstream/LICENSE)。
- [上游版本](build/upstream.json)和[变更清单](build/upstream-changes.json)对应本版的归档基线。原版构建输入共 37,995 个文件，工作台变更 33 个文件并增加 9 个文件。另有一个仅用于保留工作线程处理程序源码的 Git 忽略规则。目录不包含上游 Git 历史、安装缓存和构建输出。
- [终端隔离支持材料](team/guest/wb-native14/bundle)内保留原版权说明和许可文件。外部依赖分别由 [桌面锁文件](native/upstream/pnpm-lock.yaml)、[手机锁文件](native/upstream/mobile/pnpm-lock.yaml)、[网关锁文件](team/program/package-lock.json)及[离线输入清单](build/inputs.lock.json)标识。
- 原生组件、供应商 CLI 和系统环境由部署方单独提供。此源码包不包含这些独立安装程序、模型权重或可转让的订阅。仓库未对团队自有代码另行指定开源许可证。
