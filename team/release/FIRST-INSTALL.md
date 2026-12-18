# Orca Team 首次安装

面向未安装过 Orca Team 的独立环境。准备团队包内候选双镜、相同版本的候选程序与上游锁、私有安装目录、覆盖 `*.team.test` 的 TLS 证书及私有密钥。宿主需 ARM64 Linux、能使用本机专用 Docker Unix socket 的普通用户、Python 3.11 以上、Git、OpenSSL。只向部署专用引擎导入团队与 PG 镜像。初始化使用独立 PostgreSQL 数据库和工作区，无须邮件服务或其他系统账号。Agent 默认关闭。

普通门户首装不依赖工作台磁盘。首位管理员登录后可以管理成员和项目。启用个人或项目工作台前，须配置并核验两只专用定长卷。按 [工作台持久磁盘上限](STORAGE.md) 准备。条件缺失时工作台拒绝无上限启动。

恢复首装后的同版本数据，使用 [同版封存、对账与恢复](RECOVERY.md)。该入口使用单槽恢复审批。
## 准备并等待批准

由安装负责人创建权限为 0700 的专用父目录和审批目录。下例在包根执行。变量均指绝对路径。

```bash
./team-release verify
./team-release prepare-first --database orca_team --organization team --administrator team-admin \
  --output "$review/first-pending.json"
```

待批计划记录候选程序、两镜归档描述及团队镜像摘要。由获准所有者核对计划和保留的候选上游锁，另存审批后的计划，并通过可信渠道将其完整 SHA-256 交给部署人员。首装入口只接受明确记录 `approved-local` 状态、非空审批引用且摘要吻合的原组合。准备命令始终产出 `pending`。实际旧安装、回退镜像槽、升级前卷及旧版锁均不属于首装输入。

## 安装及启动

从专用引擎加载已经校验的 `candidate/images/images.tar.gz`。目标须尚不存在或为专用父目录下的空目录。通过私有标准输入提供首位管理员密码，避免参数、终端回显和日志。下例用私有 Bash 提示读取合法密码。

```bash
docker --host unix:///var/run/docker.sock image load --input candidate/images/images.tar.gz
read -rs -p 'First administrator password: ' orca_first_password
printf '\n'
printf '%s\n' "$orca_first_password" | ./team-release install-first \
  --plan "$approved" --plan-sha256 "$approved_sha256" --target "$target" \
  --tls-cert "$cert" --tls-key "$key"
unset orca_first_password
python3 -E -s -B "$target/runtime/bin/pg_first_install.py" run-first \
  --plan "$approved" --plan-sha256 "$approved_sha256" --target "$target"
```

安装成功会返回 `initializationClosed: true`。非空目标直接拒绝，运行中的私有服务输出 HTTPS Unix socket 位置。用部署专用的 TLS 路由接入 `portal.team.test:8443`，并从产品登录页以首位管理员身份登录。访问 **Members → Invite a member**，输入成员用户名并私下交接页面一次性代码。成员通过 **Accept an invitation** 填写代码并设置自己的密码。代码仅限本次门户运行使用一次，最长有效 30 分钟。重发替换同名未使用代码，门户重启后需要重新发放。页面不发外部通知。

用 SIGINT 或 SIGTERM 正常停止。若安装提示保留暂存目录，先核对所列本轮容器标签和进程均已退出，再由操作者处理该专用目录。保留已安装目录、获准计划和专用 TLS 材料供重启。后续已有安装的升级、整卷封存与独立恢复沿 [升级和恢复说明](README.md)。
