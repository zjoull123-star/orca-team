# 首装后的同版封存、对账与独立恢复

空目标无法访问原安装时，使用 [同版独立恢复](OFFLINE-AUTHORITY.md)。

使用原首装的同一发布候选、团队镜像和 PG 镜像，在专用空目标恢复已获准的 PG 和工作台完整卷。当前可运行或保留的安装负责提供可信的现行撤权与集群身份。该安装必须先停写。若权威安装或现行撤权依据不可核实，保持关闭，交获准人员离线核对。

## 停机与封存

停止门户进程并等待 PostgreSQL 停止，按现有流程处理仍活动的工作台、设备和授权。下面各变量指独立的绝对路径。每套材料的摘要从获准交接或已校验的版本表获取。

```bash
pg_offline="$package/candidate/program/bin/pg_offline.py"
python3 -B "$pg_offline" seal --source "$current" --target "$backup" \
  --database "$database" --organization "$organization" --release-sha256 "$release_sha" \
  --close-sessions
python3 -B "$pg_offline" inspect-backup-scope --backup "$backup" --backup-sha256 "$backup_sha"
```

`--close-sessions` 是显式维护动作。封存时核对停写状态和项目目录后，关闭该专用数据库中的门户会话，员工下次需重新登录。若仍有工作台、设备授权或准备事务，先处理这些资源。默认 `seal` 继续要求已经关闭会话。封存输出中的 `backupSha256` 绑定发布物料、源项目目录、整卷文件摘要和权限记录。

## 单槽待批

```bash
"$package/team-release" prepare-recovery \
  --candidate "$package/candidate/program" "$release_sha" \
    "$package/candidate/images" "$descriptor_sha" "$backup" "$backup_sha" \
  --database "$database" --organization "$organization" --output "$pending_plan"
```

准备仅核对封存清单及对应发布物料。旧清单若缺少发布与项目绑定，请由封存责任方从可核实的同版来源重新封存。所有者按原流程批准该确切备份的完整卷范围，在独立批准件中填写 `candidate.volumeScope`，明确获准项目和排除项目，再分开交付批准件及其 SHA-256。原待批件作为留档。首装批准只覆盖安装，恢复须另行批准。

## 对账与启用

现行权限与原封存不同时，先使用该原备份的获准计划，在独立新路径复用正常账号权限离线对账。对账仅执行受支持的撤权和降权。操作员口令从本人私有常规文件读取。出现其他授权变化，保持关闭并交获准人员核实。

```bash
python3 -B "$pg_offline" reconcile --slot candidate \
  --plan "$approved_plan" --plan-sha256 "$approved_plan_sha" \
  --current "$current" --target "$reconciled_backup" --backup "$backup" \
  --release-sha256 "$release_sha" --team-image "$team_image" --backup-sha256 "$backup_sha" \
  --database "$database" --organization "$organization" --operator "$operator" \
  --password-file "$private_operator_input"
```

对账输出的新备份仍为待批。对较新的备份和摘要重新执行 `prepare-recovery`，取得新的整卷批准件与可信摘要。现行权限吻合时可直接使用已批准的对应备份。确认离线引擎已导入计划中的团队和 PG 镜像。启动命令使用新的空目标目录。

```bash
python3 -B "$pg_offline" deploy --slot candidate \
  --plan "$approved_plan" --plan-sha256 "$approved_plan_sha" \
  --current "$current" --target "$new_target" --program "$package/candidate/program" \
  --backup "$approved_backup" --tls-cert "$cert" --tls-key "$key"
```

确认业务数据和撤权后，保留本轮发布、原封存、新封存及审批记录。正常停机保留恢复卷。再次启动已恢复安装时，用该安装的 `runtime/bin/pg_offline.py run --slot candidate` 传入相同 `--plan`、`--plan-sha256`、`--target` 及已停写的 `--current`。已恢复安装作为下一轮权威来源时，沿正常治理标记部署身份并保留当前卷。升级或旧版回退仍沿 [原部署流程](README.md) 使用实际不同版本的组合及对应批准。

受限工作台整卷的离线恢复采用 [先暂存、准备原镜像挂载、再运行](OFFLINE-AUTHORITY.md)。暂存及启动均使用获准组合，启动会读回受限镜像挂载及原入册回执。

独立离线恢复的目标保存原封存清单供批准摘要复核。保留原入册回执，并为已恢复的受限卷挂载实际镜像。适用条件与兼容处理见 [独立恢复](OFFLINE-AUTHORITY.md)。
