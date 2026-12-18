# 第15项本地候选审批准备

本流程按照 V3 第14节第374–384行及原 backlog 第15项。以操作员独立取得的冻结锁 SHA-256 核对候选，复用 `inventory-handoff`、`prepare-first`、`prepare-candidate`、`candidate-status` 和 `inspect-rollback`。工具只生成待审资料。正式审批、试点及发布状态由原流程决定。

## 冻结组合与人工关口

本交付参考 V3 的稳定标签 `v1.4.310`。检查记录绑定了解引用提交及树、原始 ARM64 发行件和校验清单、可选 Team 补丁构建、Web、构建与随包 Node、pnpm、适配器、Agent CLI 清单、程序清单和实际 OCI 镜像。Team 服务件为可选补丁构建，版本锁另列原官方 ARM64 资产，Agent CLI 清单在这份构建中为空。包内提交锁用于离线相等性核对。

V3 第374行建议每天检查候选，常规发布每周选一个稳定版本，紧急安全更新单独处理。获准的发现阶段须核对实际稳定标签、解引用 SHA、资产与官方校验清单。标签变动或资产不全时暂停。人工差异审查比对原方案的 128 个随包文件、协议字段、权限及完整 Git 新增差异，重点覆盖注册、配对、密钥、升级、存储及 Web。成套构建以同标签服务与 Web 为准。使用可选补丁前按原流程做 `git apply --check`。这次直接复用锁定产物；本地流程记录不承担在线发现、重新审查差异或执行构建。

两名实际内部用户、至少一个工作日的灰度始终列为未运行。开始前由所有者审核适用兼容结果、授权隔离目标、逐实例固定实际 Web 包。后续升级先在隔离副本升级与重置配对，确认旧标签页可重连或明确提示刷新。正式切换按原顺序停止派发、排空或可恢复取消执行并停写封存一致性快照；分批切换，保留上一套镜像、静态资源和数据，同卷禁止双写。本工具无审批、灰度、部署或强制放行参数。

## e818 首装

e818 确认本次现场为首次安装，按空目标准备待批计划。A20 同版针对所选 Web 与服务组合；两个跨版本方向及 A21 旧卷回退列为首装不适用。保留各历史报告的原组合，正式首装仍需授权、独立空目标、TLS 及适用同版核验。

变量 `package` 是本地冻结包副本的绝对路径，`candidate_lock_sha256` 是通过可信渠道交付的外层锁摘要，`review` 是包外的私有新目录。以下人名和标识为本地样例。首装只可指定无旧装的目标，实际目标在正式首装时由原入口核对。

```sh
umask 077
mkdir -m 700 -- "$review"
"$package/team-release" verify
"$package/team-release" inventory-handoff --mode first-install \
  --candidate-lock-sha256 "$candidate_lock_sha256" \
  --first-plan orca_local demo-tenant admin_demo "$review/first-plan.json" \
  > "$review/first-status.json"
```

报告分别显示所选组合的证据适用性、历史实测和放行门槛。输出的计划沿原待批格式，审批状态为 `pending`。也可省略 `--first-plan` 仅做只读盘点，随后使用原 `prepare-first`。

## 后续升级

使用安装责任人提供的实际旧版程序、镜像、安装记录及可信摘要。候选卷与回退卷须是各自获准的完整独立封存，回退锁可用旧程序内嵌锁或可信的外置锁。参考旧版仍按参考来源盘点，历史组合保持原绑定。

```sh
"$package/team-release" inventory-handoff --mode upgrade \
  --candidate-lock-sha256 "$candidate_lock_sha256" \
  --candidate-backup "$candidate_backup" \
  --rollback-materials "$old_program" "$old_images" --rollback-backup "$old_backup" \
  --rollback-source-file "$old_restore_record" --rollback-source-sha256 "$old_restore_sha256" \
  --rollback-lock-file "$old_upstream_lock" --rollback-lock-sha256 "$old_lock_sha256" \
  > "$review/upgrade-inventory.json"
```

外置旧锁参数仅在外置锁适用时传入。已有实测报告由 `--evidence-report CHECK REPORT` 逐项提交，配套 `--recorded-evidence-index INDEX TRUSTED_SHA256`。也可采用可信的 `--evidence-handoff HANDOFF TRUSTED_SHA256`。可用 `--evidence-index-output NEW_FILE` 保存原有记录。所需清单、可信旧装记录、旧版锁和适用的组合证据都齐备时，工具生成 `prepareArguments` 供原待批入口复核。卷完整性和权限由原待批入口核验。A20 逐端比对实际 Web／服务版本与摘要，双 310 槽不构成两个跨版方向。A21 比对两套程序、镜像和对应卷摘要，安装来源、撤权及失败增量由既有送审和回退流程核对。表内 `matches-combination` 是指纹匹配，报告内容仍由审核人复核。随件历史目录单独列出，前期原版本成功记录保持可查。

```sh
python3 -B - "$review/upgrade-inventory.json" "$package" "$database" "$organization" "$review/pending" <<'PY'
import json
from pathlib import Path
import subprocess
import sys

source, package, database, organization, output = sys.argv[1:]
requested = json.loads(Path(source).read_text())["prepareArguments"]
if not requested:
    raise SystemExit("缺少候选或实际旧版／备份输入，以及适用的证据索引")
subprocess.run([str(Path(package) / "team-release"), "prepare-candidate", *requested,
                "--database", database, "--organization", organization, "--output", output], check=True)
PY
handoff_sha=$(sha256sum "$review/pending/handoff.json" | cut -d ' ' -f1)
"$package/team-release" candidate-status --handoff "$review/pending" \
  --handoff-sha256 "$handoff_sha" --operator
```

放行前另核实正式批准、现行撤权、适用失败写入对账、隔离升级与重置配对，以及正式两人灰度。 [现有升级与回退说明](README.md) · [首装入口](FIRST-INSTALL.md)
