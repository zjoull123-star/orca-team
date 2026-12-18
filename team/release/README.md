# Orca Team 离线候选待批

空环境首次部署使用 [首装操作](FIRST-INSTALL.md)。本页的候选与回退组合用于既有安装的升级和恢复。
同版本备份恢复使用 [同版封存、对账与恢复](RECOVERY.md)，原升级回退入口仍使用双槽计划。
空环境无法访问原安装时，用 [同版独立恢复](OFFLINE-AUTHORITY.md) 准备独立的现行撤权记录与审批。
在私有目录保存本包，用 `team-release` 校验物料、核对上一版本、准备待批交接、查看状态和核对可选的本地替身依赖。本批加强 Linux ARM64 团队镜像的受管旧卷停止记录校验，并让离线交接核对 A20 实测端点。第 14 项人工审阅页面、离线 Pi 依赖门禁、源端封存、PG17.12 和参考旧版继续沿用。既有兼容、回退和同卷重启记录继续按其原运行物料交接。 [物料表](VERSIONS.tsv) · 交付源码清单（原发布资料中的 `references/SOURCE-506-STOP-BINDING.tsv`） · 第 14 项证据（原发布资料中的 `references/d14-pg-review-flow.REVIEW-DELTA.tar.gz`） · A18 复核边界（原发布资料中的 `references/a18-pg-scope.REVIEW-SCOPE.md`）

当前第15项的冻结版本核对、e818 首装和后续升级离线审批准备见 [第15项本地候选审批准备](LOCAL-CANDIDATE-REVIEW.md)。

## 核对实际旧版

需要三类离线输入。

1. 实际旧程序目录、镜像交付目录和两份可信 SHA-256。程序清单在 `SHA256.json`，镜像描述在 `images.json`，镜像归档随描述交付。
2. 现场有权操作者提供的上一安装 `restore.json` 副本与可信摘要。使用其程序和团队镜像身份核对旧版，`prepare-candidate` 还会比对数据库名及组织。该文件中的安装来源备份与本次升级前快照是两个独立记录。
3. 若旧程序没有内嵌上游锁，提供同版本的旧上游锁文件与可信摘要。外置锁不改旧程序或镜像；内外锁并存时须一致。已有签名和审批惯例保持原样。

本包的 `rollback-reference/` 是较早交付的参考物料。仅当现场提供的安装记录也指向它，才可登记为本次选择的旧材料。旧程序与镜像核验成功也只表示物料身份吻合。缺失安装记录或上游锁时，状态继续显示缺项。

```bash
package=/absolute/path/to/package
"$package/team-release" verify
"$package/team-release" inspect-rollback \
  --program "$old_program" --release-sha256 "$old_release_sha" \
  --images "$old_images" --images-json-sha256 "$old_images_json_sha" \
  --rollback-source "$old_restore_json" "$old_restore_sha" \
  --rollback-lock "$old_upstream_lock" "$old_lock_sha"
```

如旧程序已有有效内嵌锁，可省略 `--rollback-lock`。现场记录暂缺时可省略 `--rollback-source` 做物料盘点，结果仍会列为来源待核。

## 盘点手头的离线材料

`inventory-handoff` 只读检查明确指定的路径。它提取程序清单、镜像描述及归档的 SHA-256，列出本机组件和上游锁，并核对本地程序与归档的一致性。两个卷只取 `manifest.json` 摘要。`prepare-candidate` 核对已钉住的卷清单，卷内容在确认整卷授权后由 `select` 或恢复流程校验。盘点中的本地计算值表示本次输入的字节身份。现场旧版仍需由有权操作者提供实际安装记录及独立取得的可信摘要。

```bash
umask 077
inventory_root=$(mktemp -d /tmp/orca-inventory.XXXXXXXX)
"$package/team-release" inventory-handoff \
  --candidate-materials "$package/candidate/program" "$package/candidate/images" \
  --candidate-backup "$candidate_backup" \
  --rollback-materials "$old_program" "$old_images" \
  --rollback-backup "$pre_upgrade_backup" \
  --rollback-source-file "$old_restore_json" \
  --evidence-handoff "$prior_handoff" "$prior_handoff_sha" \
  --evidence-index-output "$inventory_root/recorded-index.json" \
  > "$inventory_root/inventory.json"
```

- 输入暂缺时省略对应选项，查看 `missingItems` 及 `evidenceApplicability`。实际旧安装记录如有独立可信摘要，用 `--rollback-source-sha256` 提供。外置锁用 `--rollback-lock-file` 及 `--rollback-lock-sha256`。未提供可信摘要或摘要错配的输入只显示盘点状态。文件与已选旧材料的指纹差异另见 `oldInstallationRecord.differingFields`。
- 用 `--evidence-handoff DIRECTORY TRUSTED_SHA256` 复用既有交接件的报告及已记录组合。若使用单独的既有索引，则提供 `--recorded-evidence-index INDEX_JSON TRUSTED_SHA256`，并用 `--evidence-report CHECK REPORT` 逐项指定对应报告。每项只选择一份报告。直接指定没有组合记录的报告时，清单保留其摘要并列为历史参考。指纹吻合后，报告的行为和结论仍须人工审阅。
- `--evidence-index-output` 将现有绑定抄录到独立的新文件。若只查看，可省略该选项。提供两套材料和卷，且存在的证据绑定可引用到相应索引时，`prepareArguments` 列出供原待批入口使用的参数，避免抄写摘要。依旧由操作者补充 `--database`、`--organization` 和 `--output`。缺项可随草稿保留，候选及回退仍待既有审批。

有 `jq` 时可将参数数组原样传给待批入口。只在已审阅盘点输出后执行。

```bash
if jq -e '.prepareArguments | length > 0' "$inventory_root/inventory.json" >/dev/null; then
  mapfile -d '' -t prepare_args < <(jq -j '.prepareArguments[] | ., "\u0000"' "$inventory_root/inventory.json")
  "$package/team-release" prepare-candidate "${prepare_args[@]}" \
    --database "$database" --organization "$organization" --output "$inventory_root/request"
fi
```

## 准备并查看待批

另需候选及升级前两个独立完整停机卷、可信摘要、同一 PG 集群的数据库和组织标识，以及一个私有父目录下的新输出路径。保留原数据与原交接件。证据可先缺席并在状态中列缺口。

```bash
umask 077
review_root=$(mktemp -d /tmp/orca-pending.XXXXXXXX)
handoff="$review_root/request"
"$package/team-release" prepare-candidate \
  --candidate "$package/candidate/program" "$candidate_release_sha" \
              "$package/candidate/images" "$candidate_images_json_sha" \
              "$candidate_backup" "$candidate_backup_sha" \
  --rollback "$old_program" "$old_release_sha" "$old_images" "$old_images_json_sha" \
             "$pre_upgrade_backup" "$pre_upgrade_backup_sha" \
  --rollback-source "$old_restore_json" "$old_restore_sha" \
  --database "$database" --organization "$organization" --output "$handoff" \
  > "$review_root/submitted.json"
```

如果需要外置上游锁，同样附加 `--rollback-lock "$old_upstream_lock" "$old_lock_sha"`。有报告时可重复传入 `--evidence CHECK REPORT SHA256`，以及一份 `--evidence-index INDEX_JSON SHA256`。不带指纹的旧报告仍可随件交接，状态会列为历史参考。

### 证据组合

索引以及报告使用各自的可信摘要。索引应记录**证据产生时**的物料指纹。以下是结构示例，尖括号内容应替换成实际指纹。

```json
{
  "format": "orca-team-release-evidence-v1",
  "checks": {
    "a20-older-web": {
      "kind": "observed-run",
      "reportSha256": "<报告 SHA-256>",
      "combination": {
        "candidate": {"releaseSha256": "<候选清单 SHA-256>", "teamImage": "sha256:<候选镜像 ID>"},
        "rollback": {"releaseSha256": "<旧程序清单 SHA-256>", "teamImage": "sha256:<旧镜像 ID>"}
      },
      "webService": {
        "web": {"version": "1.4.309", "bundleSha256": "<实测 Web 清单 SHA-256>"},
        "service": {"version": "1.4.310", "archiveSha256": "<实测服务归档 SHA-256>"}
      }
    }
  }
}
```

- `a20-same-version` 比较 `candidate` 程序、镜像和两端的实际版本、摘要。另记连接、断线重连、数据与布局。
- `a20-older-web` 和 `a20-newer-web` 比较两侧程序及镜像，并按各自方向比对实际 Web 清单及服务归档摘要。报告分别保留初次连接、实际升级或传输中断、重连、数据及布局结论。两槽同一原生版本，或两槽共用可辨认版本所需的 Web 资源或服务归档时，状态不会将换槽或换团队标签计为跨版。
- `a21-paired-rollback` 同时比较两侧程序、镜像和各自的 `backupSha256`。报告应记录实际回退和数据、撤权及失败写入核对。
- `kind: "reference"` 明确标为参考。现场来源未核、旧锁缺失、报告无指纹或指纹错配时，相关旧版证据仍列为历史参考。没有 `webService` 的已有 A20 索引仍可打开和移交，状态将缺少完整端点绑定的报告列为历史参考。仅有索引但未附相符报告时拒绝提交。勿给历史报告填上新包印记。

把上一命令输出的 `handoffSha256` 作为 `handoff_sha`。状态返回 `offlineReview`、逐项 `evidenceApplicability` 和 `evidenceStillNeeded`。`matches-combination` 只表示所记录的指纹与已核对的组合一致，报告内容和结果仍需人工审阅。门户保持关闭，两套计划保持待批。

```bash
"$package/team-release" candidate-status --handoff "$handoff" --handoff-sha256 "$handoff_sha"
"$package/team-release" candidate-status --handoff "$handoff" --handoff-sha256 "$handoff_sha" --operator
```

默认命令仍输出原机器接口 JSON。加 `--operator` 读取同一次核验的交付清单，分别查看现场旧版来源及可信锁、当前组合的 A20 同版和两个方向、A21 成套回退、审批状态与可选合成依赖。先按提示补齐现场来源或缺失锁，再以实际组合的报告和摘要准备新的待批目录。报告指纹吻合后继续人工复核与原审批流程。

包内 `examples/previous-5d48c778/HANDOFF.SHA256` 保留上一版的打包状态样例。其两份合成封存清单未包含物理卷或现场来源。两槽保持待批，错版报告仍显示为历史参考。

## 确认 A29 整卷读取范围

`prepare-candidate` 只读卷的 `manifest.json`，待批输出的 `backupRead.scope` 为 `manifest-only`。待审阶段由掌握封存记录的责任人提供与各自 `backupSha256` 对应的**全量**项目清单。所有者通过原审批流程分别确认候选和回退方案，在正式批准的计划中按每个获准方案填写 `volumeScope`，并通过既有可信渠道提供最终计划摘要。下面只有结构示例，两个 UUID 均为合成占位。

```json
{
  "mode": "whole-pg-workspace",
  "inventoryProjects": ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"],
  "approvedProjects": ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"],
  "excludedProjects": []
}
```

`inventoryProjects` 来自封存时的源项目目录和相应的交接记录。`approvedProjects` 必须覆盖其中每一个项目，`excludedProjects` 记录明确排除的项目且不得与卷内项目交叉。`whole-pg-workspace` 同时确认读取整个 PG 与工作台卷及其必要的非项目数据。计划沿用实际门户组织短名，源记录还保留相应组织 UUID。核对数据库、程序、镜像及备份摘要。单项目成员角色和操作者自行填写或计算的摘要不能替代所有者对这套实际卷的批准。旧备份若无可靠的完整清单，保持关闭，向封存责任人取回可靠清单，或提供独立且获准的完整备份。禁止从物理 PG 卷裁切单个项目。

### 源端封存与独立核对

由获准管理源安装的非特权系统账号执行。先按现有停写流程停止门户、PG 和工作台写入，在新建私有父目录下选择独立且不存在的输出。封存程序持有原安装的维护租约，用私有维护 PG 读取组织和项目目录、现行授权摘要及必要收据，在停止 PG 后继续持有租约直到新卷封存。若目录记录不全、项目视图不一致、发现其他业务数据库或组织、失去停写条件或收据未核全，先处理缺项。

```bash
pg_offline="$program/bin/pg_offline.py"
python3 -B "$pg_offline" seal --source "$stopped_installation" --target "$new_backup" \
  --database "$database" --organization "$organization_slug" --release-sha256 "$release_sha256"

python3 -B "$pg_offline" inspect-backup-scope --backup "$received_backup" --backup-sha256 "$trusted_backup_sha256"
```

封存输出的 `backupSha256` 绑定同一份 `manifest.json` 的卷文件摘要和 `sourceProjectInventory`。该记录只含目录格式、数据库、组织短名和 UUID、排序的项目 UUID。通过既有可信渠道传递摘要，接收方的核对只读封存清单，缺字段会明确提示。读取门禁另对照已批准范围，源目录的存在不会批准方案。目录核对覆盖该窗口 PG 中的项目登记。责任方仍须确认未登记或独立托管的资源以及获准的整卷范围。对账后的新清单来自对账完成的新卷，只供以后该摘要的读前核对。暂存后的复核属于开放前的第二道检查。

`select`、`deploy`、直接 `restore` 和 `reconcile` 在读取卷内业务数据之前检查计划。直接 `restore` 和 `reconcile` 须额外提供已有计划参数 `--plan PATH --plan-sha256 SHA256 --slot candidate|rollback`。`restore` 同时校验 `--team-image` 与所选方案的镜像 ID。`reconcile` 使用现有授权范围读取源卷，重新封存后的新卷摘要仍须另行审批。获准后按封存清单校验整卷，恢复阶段也会在开放前核对目标项目目录。项目范围拒绝、读取统计和说明不输出项目内容。

曾采用旧入口的待批件仍可查看。已经封存的较旧回退程序须通过本包的 `deploy` 门禁选取，直接运行旧程序仅具有旧版行为。新候选的重启会再次核对现行授权和首次暂存记录的范围。若审批范围与实际卷不一致，提供新的独立且获准的完整备份及其摘要后再议。

### 受管旧版回退

现场先用 `inspect-rollback` 核实真实旧装记录、程序和镜像。使用原审批计划，选择独立的升级前完整卷，并按选中回退方案处理失败写入。随件旧版和本地合成卷可用于复验，现场版本仍以实际移交记录为准。

```bash
python3 -B "$program/bin/pg_offline.py" deploy --slot rollback \
  --plan "$approved_plan" --plan-sha256 "$trusted_plan_sha256" \
  --program "$locked_old_program" --backup "$locked_pre_upgrade_backup" \
  --current "$stopped_current" --target "$independent_empty_target" \
  --tls-cert "$local_cert" --tls-key "$local_key"
```

`--current` 是停写的现行权威安装。存在已批准的失败写入导出时按计划附 `--failed-export PATH`。对于本包核实的冻结旧版接口，新门禁先核对范围、撤权和集群，再调用其 `restore` 暂存并复核项目目录。之后通过私有临时 v1 计划调用真实旧版 `run`。临时计划将已获批回退组合映射到旧 CLI 唯一可开放的 `candidate` 槽，另一槽保持待批，外部审批计划保持原样。原租约覆盖旧 CLI 现行授权复查、目标库核对和整个运行期。正常退出后清理派生计划并释放租约。未识别的旧 CLI 保持关闭，需核实准确接口后再交接。

### 已正常停机的受管旧卷重启
首轮失败的程序清单及双镜已按实算摘要标记为作废基线，仅用于历史诊断。 作废物料表（原发布资料中的 `references/VOID-MANAGED-RESTART-FIRST.tsv`）

使用新管理程序完成首次受管旧版回退后，正常停止进程并等其确认退出。目标目录的 `.managed-rollback.json` 为停止记录。该记录绑定原审批摘要、源和目标安装、旧程序／镜像、整卷范围及暂存证明。重启沿用原计划、目标及现行权威安装。

```bash
python3 -B "$program/bin/pg_offline.py" restart-rollback \
  --plan "$approved_plan" --plan-sha256 "$trusted_plan_sha256" \
  --current "$stopped_current" --target "$same_rollback_target"
```

原计划已批准失败写入导出时仍须附 `--failed-export PATH`。入口先取两边租约并核对停止记录，再检查现行撤权、实际项目范围和集群，复用旧版组件。它直接打开原目标上的数据，保留回退后写入。旧槽 `run` 仍拒绝。

旧服务正常退出且清理确认后，管理程序在仍持有两边租约时核对已检查的目录、原审批及导出摘要、安装恢复回执和暂存证明。缺项或错配时将本轮记为 `stop-unconfirmed`，保留卷与原计划，错误输出会给出处置位置。若停止记录写盘本身失败，沿目标的原活动记录核查。停止记录缺失或无法确认时保持关闭。保留写后卷和元数据，请获准维护人员核实原审批、实际目录及恢复记录。若授权变化或需重新封存，继续用既有离线对账及独立审批流程。

### 暂存后的启动失败

受管 `deploy` 暂存完成后，以及受管 `run` 重开前，在现行安装写入 `.managed-recovery.json`。由本轮启动器发起的后台容器带独有恢复标签。启动失败会保留原错误和已暂存目标，只对本轮标签核对和停止容器。确认退出后清理本轮控制目录与标记。旧 CLI 的私有派生计划退出即清理。原审批计划、备份、原卷及其他容器继续保留。

创建回执丢失、容器清单不可核或自有进程无法确认退出时，保留诊断目录和标记。记录包括恢复标识、诊断路径、目标与可核的退出状态。进程退出后内核文件锁可能已释放，持久标记继续拦住新版受管维护和恢复。获准操作者须用记录在同一独占环境核实本轮资源及目标，然后才可归档标记并按原审批入口重试。独立运行冻结旧程序具有该版本原行为。暂存完成前的失败仍由所选原恢复入口处理。

## 可选离线 Pi 合成模式

常规安装默认关闭公共 Agent 新执行，普通讨论与既有确认可用。仅在获准的合成验证安装中选择该模式。其额外依赖须独立准备。

| 外置依赖 | 固定版本或摘要 |
| --- | --- |
| 本地执行镜像 | Linux ARM64，镜像 ID `sha256:3b51c03f438cf0efdd5d135689a3e5e9e12f5ce6c6c3f5403c7224136d5ce2a9` |
| 离线 Pi 协议替身 | 既有冻结源码的 `tests/fixture/pi`，替身协议版本 1.8.0，SHA-256 `b041ed537d8d540365730ecd1daf61adeaa449345931ccc2c3bae904a9f4b1c0` |
| 随包运行组件 | Orca 1.4.310 ARM64，PG17.12。程序及团队／PG 双镜见 [物料表](VERSIONS.tsv)。 |

本地执行镜像未含在团队／PG 双镜内。合成替身作为外置测试输入提供。

```bash
"$package/team-release" inspect-public-mode --offline-public-pi "$fixture"
```

该命令按固定 ID 只读核对本地镜像、平台和指定文件的摘要，输出各依赖状态。可省略文件选项，此时替身显示未提供。`ready` 表示声明的依赖齐备，`defaultEnabled` 仍为 `false`。`unavailable` 时根据字段补齐已获准的本地物料，或继续常规安装。

确需合成验证时，在原流程已批准的候选 `deploy` 或 `run` 上显式附加 `--offline-public-pi "$fixture"`。缺少可选依赖、摘要错配或可选 worker 未就绪时，恢复入口维持普通门户和既有确认，公共新执行保持关闭。成功启用后，网关将模式标明为离线验证，产生的候选回复是合成内容。停用时按原入口停止并在去掉选项后重新运行。工作器启动、已就绪后退出及正式放行仍应按现有故障处理与审批流程执行。

## 应用入口与 A17 操作

审批后的正常安装入口仍是 `candidate/program/bin/pg_offline.py` 的 `deploy` 和 `run`。实际启用须取得所有者另行批准的计划与摘要，提供现行权威卷、双方经授权的完整备份及本地 TLS 材料，并选择独立恢复目标。本包的 `team-release` 只提供待批交接操作。

获准启动后，原发起人从讨论页的 **Project AI runs** 打开原消息的运行，使用 **Check original request status**。刷新只读取团队服务已记录的状态，不向提供方查证或重发。将运行编号交给获准维护人员。维护人员在已有授权渠道且掌握原回执时可核实原操作；状态页不会展示提供方回执、会话或运行时标识。若回执缺失或原结果无法核实，运行保持待确认，不应重派或发布。

已有私有候选可在原运行详情确认或取消。已保存的决定留在原详情，发布后的链接直接定位公开回复。未知结果等待核实且没有可审候选。新执行关闭时仍可继续讨论和处理有权限的既有候选。

仍有读取权限的发起人可在 A19 状态页查看运行未发布以及清理状态。A23 在网关标准错误记录 `workbench_pair_failed` 或 `public_ai_execution_failed`。维护人员可用代次 UUID 或运行 UUID 关联单次事件。汇总使用固定的 `event`、`status`、`reason`，清理回执适用时为 `cleanup`。授权后的运行账本保留最终业务状态。操作者应通过现有权限查阅，日志无需原始配对链接、会话正文或文件内容。 独立复核范围（原发布资料中的 `references/a19-a23.REVIEW-SCOPE.md`）

固定 Orca 1.4.310 的公共执行证据限离线 Pi 替身。历史上两席工作台的 Codex→私有 Qwen 有本地真实回包，属于工作台通道。Codex→ChatGPT 仅有空会话预检，无成功登录或模型请求。本次归档只核对已审启动器字节、双镜增量和待批状态。异常收尾沿用 e794 的合成证据，实际容器挂载、启动失败后的资源核对及租约收尾仍需要独占来宾。最终双镜组合的实际部署、A20/A21、真实提供方及正式灰度仍待验证。

## 拒绝与清理

物料摘要、镜像标记、旧版来源或外置锁不匹配时，应从可信原交接取回正确文件。若 `evidenceApplicability` 列出不同槽位的字段，保留旧报告作参考，补本组合的实测。输出位置已占用时使用新的私有目录，保留原送审件。卷内未封存路径、未停机卷及不完整卷沿用 A29 和现有产品门禁处理。

准备和查看只保留指定待批目录及重定向文件，输入均只读。正式审批之前保留交接摘要和拟送审件。只清理本次创建的私有临时输出，旧备份、冻结物料和共享镜像继续保留。正式兼容、回退、灰度和恢复测试仍需按 V3 执行。此入口不批准、不恢复、不发布。

本候选增加可选真实公共提供方和独立生命周期工具。 [Agent 支持矩阵](SUPPORT.md) · [项目公共提供方配置](PUBLIC-PROVIDER.md) · [部署配置表](CONFIGURATION.md) · [第 17 项发布与卸载入口](RELEASE-RUNBOOK.md)

在专用无网来宾使用 `team-release probe-public-pi` 做启动前依赖检查。该检查不需要项目密钥或发送提示。 [Pi 发行件与操作](PUBLIC-PROVIDER.md#arm64-pi-启用前检查)
