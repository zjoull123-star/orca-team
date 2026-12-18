# A28 受管 PostgreSQL 升级、回退与卸载

此入口只支持随包本地旧参考的固定程序和镜像。先按原流程取得旧安装的真实回执，正常停写并封存升级前整卷。源安装仍须保留，制备和切换要按原维护租约复查现行撤权。源整卷封存及原计划保持独立，候选卷必须写到新的私有路径。候选制备成功后，仍需经原计划核对、组合批准和读取范围检查才能打开网关。

制备所用计划格式为 orca-team-a28-pg-migration-v1。经本地授权并独立传递 SHA-256 的私有计划包含以下字段。

| 字段 | 值 |
|---|---|
| format | orca-team-a28-pg-migration-v1 |
| parentPackageSha256 | 398a4ae9888c2f586f09e26ef449e3ad4a9fd1b0c7f34fdb1e59cd2a81ee8c02 |
| database、organization | 旧安装登记的数据库和组织短名 |
| source | releaseSha256、teamImage、components、backupSha256、整卷 volumeScope 取原流程核对结果。restoreSha256 取旧安装 restore.json 的可信摘要 |
| candidate | 本包 VERSIONS.tsv 中候选的 releaseSha256 和 teamImage |
| approval | 有效的原本地批准，包含 status 和 reference |

旧参考和候选镜像按原离线镜像流程事先装入本轮专用引擎。现行权威旧装应正常停写且封存原回退卷。

~~~sh
"$package/team-release" prepare-a28-migration \
  --current "$stopped_original" --backup "$sealed_pre_upgrade" \
  --target "$new_candidate_seal" \
  --plan "$approved_migration_plan" --plan-sha256 "$migration_plan_pin"
~~~

输出绑定两份独立卷。原 prepare-candidate 使用新候选卷及原回退卷生成待批组合。已有候选写入时停写后先导出、核对和保留导出件，由原审批把真实导出摘要绑定到回退槽，再调用受管 deploy --slot rollback。权限变化时仍按既有离线对账规则处理。旧槽的构件、参数和清理保持在固定旧版本契约内。

回退目标正常停止后，保留原部署计划、对应的停写候选和原回退导出。用原参数做卸载预检，预检通过后才按现有流程加 --apply。批准中的失败写入状态为已对账时同时传 --failed-export。

~~~sh
"$package/team-release" uninstall --target "$stopped_rollback" \
  --current "$stopped_candidate" --plan "$approved_deployment_plan" \
  --plan-sha256 "$deployment_plan_pin"
~~~

卸载只移除已核验的运行程序目录。数据卷、原恢复回执、旧槽停止记录和独立封存均保留。批准、停止证据、来源、目标目录身份或引擎状态无法确认时保持关闭。
