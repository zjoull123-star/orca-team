# 交接索引

## 接手证据位置

| 用途 | 仓库中的位置 |
| --- | --- |
| 上游提交和原始归档标识 | [版本来源](../../build/upstream.json) |
| 当前工作台与原版的差异 | [补丁](../../patches/orca-1.4.310-team.patch) · [前后摘要](../../build/upstream-changes.json) |
| 外部输入 | [逐项锁定清单](../../build/inputs.lock.json) |
| 服务与客户端版本 | [构建参考值](../../build/release-reference.json) |
| 构建与日常核对 | [操作说明](../BUILD.md) |
| 本机配置与回退范围 | [运行说明](../OPERATIONS.md) |

历史运行日志、审批文件、带人员信息的操作记录和冷备份由原保管方分别管理，不随仓库发布。旧版矩阵中的“已验证”只适用于当时的测试范围。
