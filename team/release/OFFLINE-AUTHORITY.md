# 空环境的同版独立恢复

目标只需经核验的同版程序及团队／PG 双镜、获准的 TLS 证书和密钥、恢复备份材料。恢复材料包括完整物理卷及封存清单、停写后单独导出的现行撤权记录，以及所有者对这组输入独立批准的计划及其摘要。目标无需读取原安装、连接原服务或携带源端操作者口令。使用私有引擎和独立空目录。

## 在源端退役工作台

先在正常门户处理需要撤权的工作台。项目范围可由项目负责人移除相应成员资格。个人工作台属于组织账号，确需撤权时由有权管理员从成员页停用该账号。确认旧配对页面已断开，并让门户继续运行至原生设备清理和旧工作台退出完成，再停止门户。不要为了制作备份停用仍须保留的账号。

若封存提示仍需确认设备退役，让现有管理入口重新运行以等待队列完成，保留工作区和清理记录。只读核对 `team.cleanup_jobs.completed_at` 和停止状态。不要手删设备账本、清理回执或卷内文件。清理状态无法确认时保持关闭并由维护人员检查。

## 在源端封存和交接

1. 完成撤权。停写并按 [同版封存](RECOVERY.md) 关闭门户会话、处理工作台和设备、停机封存。保留原件。若要使用更早的业务数据，先在源端通过现有受管对账流程处理范围和权限差异，对齐后重新封存。直接用旧卷配新撤权记录会被拒绝。
2. 在停写的权威安装上单独导出当前记录。使用新的私有输出路径。`current` 是实际权威安装，`authority_record` 是新文件。

   ```bash
   "$package/team-release" export-authority --current "$current" --output "$authority_record"
   ```

   命令核对同版身份和只读 PG 视图，发现未关闭的会话、设备、工作台授权、活跃工作台、未完成退役或准备事务时停止。记录包含捕获时间、发布和镜像标识、PG 集群标识、项目目录、停机核对结果、停用账号与撤回项目成员关系的合成或真实标识，以及覆盖身份、授权、设备和文件撤回等状态的现行摘要。它不包含凭据、私钥、会话令牌和文件内容。记录可能含内部标识，按备份访问权限交接。
3. 向所有者单独提交记录摘要，说明记录来源、捕获时间和停写状态。所有者核实确由当时获准的源安装产生，确认没有后续授权变化，审核整卷所有项目，以及批准有效截止时间。不可仅从旧备份本身生成或推定现行依据。交接窗口内源端持续停写，不并行启用两个写入端。协调期间若有新撤权、源端重新开放、时钟不可靠或无法确认当前性，保持关闭并重新导出、对账及审批。

## 在目标端准备和启动

以下各路径均为独立的绝对路径。审批摘要须从获准的独立审批渠道获取。示例不自动批准。

```bash
"$package/team-release" verify
program="$package/candidate/program"
images="$package/candidate/images"
pg_offline="$program/bin/pg_offline.py"

"$package/team-release" prepare-recovery \
  --candidate "$program" "$release_sha" "$images" "$images_json_sha" "$backup" "$backup_sha" \
  --database "$database" --organization "$organization" --output "$pending_plan" \
  --authority-record "$authority_record" --valid-until "$valid_until"

python3 -B "$pg_offline" deploy --slot candidate \
  --plan "$approved_plan" --plan-sha256 "$approved_plan_sha" \
  --authority-record "$authority_record" --program "$program" --backup "$backup" --target "$empty_target" \
  --tls-cert "$tls_cert" --tls-key "$tls_key"
```

截止时间使用 UTC 整秒格式 `YYYY-MM-DDTHH:MM:SSZ`。准备命令输出待批和适用摘要。所有者按既有流程另行批准整卷及计划，并核对记录摘要和截止时间。先在目标独占引擎导入经摘要核验的双镜。明确排除卷内项目时需要另行授权的独立备份，不能切片恢复物理卷。

`deploy` 在读取卷内容前核对批准状态、现行记录和封存清单。暂存后核对实际 PG 集群、目录、权限和关闭状态，随后启动门户。在可信窗口内，停机后也可从目标的 `runtime/bin/pg_offline.py` 使用既有 `run`，同时提供同一批准计划及记录，省略 `--current`。有效窗口届满时门户关闭。日常恢复后的正式切换须由负责人按部署规程处理。原有在线核对、升级回退和源端对账仍沿用各自入口及约束。

摘要可证明字节和组合一致。断网目标无法验证记录作者的现场操作、可信时钟或导出后是否发生过新的撤权。若无法经独立交接核实这些前提，保持关闭。仅合成审批的试验不适用正式启用。

## 含受限工作台存储的恢复

获准备份含受限存储锚点时，向上述 `deploy` 命令添加 `--stage-only`。命令核对原审批和现行撤权，复制物理卷并处理适用回执，门户保持关闭。先在目标配置同容量的私有存储策略。对目标登记中的获准代次使用 `workbench-storage-plan "$empty_target" "$generation"`，核对所有镜像，按计划使用已恢复的原镜像准备挂载，存储步骤见 [磁盘上限](STORAGE.md)。容量、既有文件系统和入册回执须保持。对已恢复的镜像不得运行格式化命令。

挂载及 `workbench-storage-status` 核对通过后，使用同一批准件和现行撤权记录启动：

```bash
python3 -B "$empty_target/runtime/bin/pg_offline.py" run --slot candidate \
  --plan "$approved_plan" --plan-sha256 "$approved_plan_sha" --authority-record "$authority_record" \
  --target "$empty_target"
```

每次在独立撤权记录窗口内运行，都会核对当前权限及目标所有受限镜像的实际专用挂载、容量和既有入册回执。缺失或错配时保持关闭，保留已暂存的目标与诊断。段内两个命令始终省略 `--current`。

离线暂存会在目标私有配置目录保留原封存清单的确切字节。每次 `run` 用批准件的备份 SHA-256 重新校验该副本，并按清单里的原镜像、代次绑定及入册回执核验。原回执缺失、字节变更或实际挂载身份不符时，门户保持关闭。只有受信清单本来未记载的回执允许暂缺。已曾使用的工作卷回执仍须保持，新代次的状态卷可以尚未入册。旧暂存结果缺少此清单副本时，在保留现存卷和现场的前提下，用同一合法材料及适用版本重新准备独立空目标。入册回执用于限定 ext4 卷身份。PG 导入收据的对账继续走原受管事务。
