# 从源码复建

## 只读核对

Python 3.11 以上即可。进入仓库根目录运行下面的命令。源码检查不会安装依赖、请求登录或读取运行中的团队数据。

```bash
python3 -IB scripts/verify.py --snapshot
```

在 Git 目录中，检查器只遍历索引记录，并核对工作副本内容、执行位和大小写冲突。请先确认 `git status --porcelain` 为空，以免未跟踪文件混入构建。在解压的源码目录中会检查实际文件。`--snapshot` 额外核对本次上游改动、源文件数量、补丁和 12 个工作线程处理文件。日常开发时可省略此开关。

可选的 `--gitleaks /path/to/gitleaks` 使用本地已安装的 Gitleaks 8.24.3 执行脱敏扫描。基线只包含归档原版文件的路径、行号、规则和文件 SHA-256。新增命中或内容已改变的命中均需复核，脚本不会显示匹配的内容。基线不适用于以后引入的其他版本。

## 离线输入

完整构建使用普通用户的 Linux ARM64 环境，需要 Bash、Python 3.11 以上、C 编译器、GNU tar、zstd、Landlock ABI 3 以上和 libseccomp.so.2。为依赖目录和新构建目录预留约 12 GiB 空间。构建锁定 Node 24.24.0、pnpm 12.18.0、Bun 1.4.4 及工作台内的 Node 24.22.3。

实测主机使用 Ubuntu 24.04 ARM64、Python 3.12 和 GCC 13。编译器版本变化可能影响 `src/agy-guard` 的二进制摘要。先确认 `uname -m` 为 `aarch64`、`id -u` 非零，构建目录允许执行程序。主机还需 Git、GNU coreutils 和标准 C 开发头文件。使用系统的 `/usr/bin/python3` 检查版本。构建脚本会验证 Landlock 并阻止外部网络连接。

以下三种方式任选一种。在同一个 Bash 会话、仓库根目录执行，示例使用 `$HOME/orca-build` 存放输入。请将私有文件放在仓库以外。

### A. 已有校验过的输入目录

```bash
INPUTS="$HOME/orca-build/inputs"
python3 -IB scripts/inputs.py --inputs "$INPUTS"
```

该目录归构建用户所有，权限为 0700。检查器逐项核对相对路径、权限及 SHA-256，拒绝符号链接和清单外文件。预期结果为 `Verified 473 offline build inputs`。

### B. 收到维护者提供的离线包

向维护者索取 `orca-team-inputs.tar.zst` 以及通过可信渠道确认的 `orca-team-inputs.sha256`。将两者放在 `$HOME/orca-build`。不要把摘要文件放进即将解出的 `inputs/`。以下命令要求目标目录不存在。

```bash
set -euo pipefail
umask 077
CACHE="$HOME/orca-build"
INPUTS="$CACHE/inputs"
(cd "$CACHE" && sha256sum -c orca-team-inputs.sha256)
mkdir -m 700 "$INPUTS"
tar --zstd --no-same-owner --same-permissions -xf "$CACHE/orca-team-inputs.tar.zst" -C "$INPUTS"
python3 -IB scripts/inputs.py --inputs "$INPUTS"
```

维护者可用下列命令从已验证的 `INPUTS` 创建仅含锁定文件的移交包。只在有权分发依赖的环境中私下交付。不要把构建目录、完整归档或登录目录打包。

```bash
set -euo pipefail
umask 077
PACK="$(mktemp -d "$HOME/orca-inputs.XXXXXXXX")"
python3 -IB scripts/inputs.py --inputs "$INPUTS"
python3 -IB -c "import json; print(*json.load(open('build/inputs.lock.json')), sep='\n')" > "$PACK/files"
tar --zstd --no-recursion -cf "$PACK/orca-team-inputs.tar.zst" -C "$INPUTS" --verbatim-files-from -T "$PACK/files"
(cd "$PACK" && sha256sum orca-team-inputs.tar.zst > orca-team-inputs.sha256)
echo "$PACK"
```

### C. 从两份内部归档提取

以下两份归档独立保管。解压前先用 `sha256sum` 核对 [build/upstream.json](../build/upstream.json) 的 `inputs`，只使用可信且摘要一致的归档。分别解到不同的私有目录，确认下列子目录存在。

| 归档 | 需要的路径 | 用途 |
| --- | --- | --- |
| `orca-team-681f-source.tar.zst` | `kit/locked/` | 工具链、离线包缓存、原生组件和固定 CLI 依赖 |
| `R2-aa369bb4-offline.tar.zst` | `candidate/lab/program/` | PostgreSQL 客户端依赖、工作台原生运行组件和配套资源 |

将 `BASE`、`R2` 和 `INPUTS` 分别设为两份归档的解压根目录、一个尚未创建的私有依赖目录。只会提取 [输入清单](../build/inputs.lock.json) 中指定的 473 项。构建机已有此目录时跳过这一步。

```bash
umask 077
BASE="$HOME/orca-build/base"
R2="$HOME/orca-build/r2"
INPUTS="$HOME/orca-build/inputs"
python3 -IB scripts/inputs.py --kit "$BASE/kit" \
  --program "$R2/candidate/lab/program" --inputs "$INPUTS"
```

## 构建和结果

将 `OUT` 设为与仓库和缓存互不包含的新目录。以下命令会在隔离目录编译并核对本版。`--smoke` 可选，仅使用合成账号和 CLI 替身。没有运行真实的厂商授权或模型请求。

```bash
set -euo pipefail
OUT="$(mktemp -d "$HOME/orca-build.XXXXXXXX")/output"
echo "$OUT"
python3 -IB scripts/rebuild.py --inputs "$INPUTS" --out "$OUT" --snapshot --smoke
```

1. 构建器核对输入的内容和权限。随后限制文件访问与网络，安装仅来自离线缓存的依赖，重新生成 process-host、CLI、Expo 和桌面 Web。构建副本使用上游提交号生成原版资源标识，Team 的 Git 提交号独立记录。
2. 从当前源码编译 Orcad 服务、启动器和订阅管理前后端。配套工作进程、原生模块和内置运行时按锁复用。项目和个人工作台的源文件按 [profiles/omit.json](../profiles/omit.json) 与对应覆盖目录分别组装。
3. 在 `$OUT/stage/dist` 查看桌面及手机资源。`$OUT/native/lab/program/orca` 是个人工作台程序，`$OUT/native/account-runtime` 是订阅账号服务。项目网关程序在 `$OUT/team/program`，项目父版对照在 `$OUT/profiles/base/program`。测试版发布工具仍需要独立的运行绑定和受管物料。
4. `--snapshot` 核对 [本版参考值](../build/release-reference.json)。比较目录时，对按相对路径排序的文件逐一生成 `SHA256  相对路径` 行，再对包含换行的完整清单计算 SHA-256。源码改动后可先不带该开关构建，确认变更后再更新对应参考值。

只需复核此前构建的输出时运行 `python3 -IB scripts/check-build.py "$OUT" --snapshot`。构建目录中会出现依赖、内部文件和临时数据，请始终把它放在 Git 仓库之外。

## 验收与排错

核对本版输出时，以 [release-reference.json](../build/release-reference.json) 为准。以下值便于识别本次构建。

| 检查项 | 预期结果 |
| --- | --- |
| Orcad 与 Web | `0.1.0+689585053a73`、2,061 个前端文件，Web 摘要为 `f431f513209b3ff3f53d5e08fc9417d51afb6b4a7d17c04d87ac4fc5fd389ffb` |
| 目录摘要 | 8 组 `Matched`，包括完整 CLI 的 527 个文件和门户 `src` 的 31 个文件 |
| `--smoke` | 普通成员管理权限被拒绝、切换账号后过期读数被丢弃、Claude 和 Codex 模拟回复成功、agy 仅查询用量 |
| 最后一行 | `Build complete. No deployment or provider calls.` |

- 出现 `Unexpected content or mode` 时，按输入锁重新提取报错项。不要对整个目录递归修改权限。
- 出现 `File exists` 时，保留旧输出，用新的 `OUT` 重建。若显示 `Permission denied`，检查临时目录的执行权限、Landlock 支持和输入目录所有权。
- 出现 `Unexpected catalog` 或目录摘要不符时，检查源码提交、工具链、锁文件和构建日志。桌面构建日志位于 `$OUT/web-build.log`。确认差异前不要改写参考值。
- 通过构建后请按[部署与回退](DEPLOY.md)准备站点。构建只验证程序及指定模拟路径，不覆盖真实登录、推理、挂卷和数据恢复。

## 跟进上游

`native/upstream` 已包含适配改动，日常构建直接使用。查阅 [26 文件增量](../patches/orca-1.4.310-team.patch) 和 [各文件摘要](../build/upstream-changes.json) 可以定位原版差异。

需要独立重放时，在仓库外的空目录解开 `kit/source/orca.tar.zst` 与 `kit/source/cli-upstream-inputs.tar.zst`，两者放在同一目录。将 `PATCH` 设为本仓库补丁的绝对路径，在解开的原版目录运行 `git apply -p2 --check "$PATCH"`，成功后再执行 `git apply -p2 "$PATCH"`。请勿在已适配的源码上重复应用。
