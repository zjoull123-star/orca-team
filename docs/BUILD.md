# 从源码复建

## 只读核对

Python 3.11 以上即可。进入仓库根目录运行下面的命令。源码检查不会安装依赖、请求登录或读取运行中的团队数据。

```bash
python3 -IB scripts/verify.py --snapshot
```

在 Git 目录中会核对暂存区与工作副本的文件内容、执行位和大小写冲突。在解压的源码目录中会检查实际文件。`--snapshot` 额外核对本次上游改动、源文件数量、补丁和 12 个工作线程处理文件。日常开发时可省略此开关。

可选的 `--gitleaks /path/to/gitleaks` 使用本地已安装的 Gitleaks 8.24.3 执行脱敏扫描。基线只包含归档原版文件的路径、行号、规则和文件 SHA-256。新增命中或内容已改变的命中均需复核，脚本不会显示匹配的内容。基线不适用于以后引入的其他版本。

## 离线输入

完整构建使用普通用户的 Linux ARM64 环境，需要 Bash、Python 3.11 以上、C 编译器、GNU tar、zstd、Landlock ABI 3 以上和 libseccomp.so.2。为依赖目录和新构建目录预留约 12 GiB 空间。构建锁定 Node 24.24.0、pnpm 12.18.0、Bun 1.4.4 及工作台内的 Node 24.22.3。

已备有私有依赖目录时，将 `INPUTS` 设为该目录的绝对路径，直接执行 `python3 -IB scripts/inputs.py --inputs "$INPUTS"`。其余环境先在仓库外核对并解开以下两份内部归档。可使用 `sha256sum` 对照 [build/upstream.json](../build/upstream.json) 的 `inputs`。归档由项目维护者独立保管。

| 归档 | 需要的路径 | 用途 |
| --- | --- | --- |
| `orca-team-681f-source.tar.zst` | `kit/locked/` | 工具链、离线包缓存、原生组件和固定 CLI 依赖 |
| `R2-aa369bb4-offline.tar.zst` | `candidate/lab/program/` | PostgreSQL 客户端依赖、工作台原生运行组件和配套资源 |

将 `BASE`、`R2` 和 `INPUTS` 分别设为两份归档的解压根目录、一个尚未创建的私有依赖目录。只会提取 [输入清单](../build/inputs.lock.json) 中指定的 473 项。构建机已有此目录时跳过这一步。

```bash
umask 077
python3 -IB scripts/inputs.py --kit "$BASE/kit" \
  --program "$R2/candidate/lab/program" --inputs "$INPUTS"
```

## 构建和结果

将 `OUT` 设为与仓库和缓存互不包含的新目录。以下命令会在隔离目录编译并核对本版。`--smoke` 可选，仅使用合成账号和 CLI 替身。没有运行真实的厂商授权或模型请求。

```bash
python3 -IB scripts/rebuild.py --inputs "$INPUTS" --out "$OUT" --snapshot --smoke
```

1. 构建器核对输入的内容和权限。随后限制文件访问与网络，安装仅来自离线缓存的依赖，重新生成 process-host、CLI、Expo 和桌面 Web。构建副本使用上游提交号生成原版资源标识，Team 的 Git 提交号独立记录。
2. 从当前源码编译 Orcad 服务、启动器和订阅管理前后端。配套工作进程、原生模块和内置运行时按锁复用。项目和个人工作台的源文件按 [profiles/omit.json](../profiles/omit.json) 与对应覆盖目录分别组装。
3. 在 `$OUT/stage/dist` 查看桌面及手机资源。`$OUT/native/lab/program/orca` 是个人工作台程序，`$OUT/native/account-runtime` 是订阅账号服务。项目网关程序在 `$OUT/team/program`，项目父版对照在 `$OUT/profiles/base/program`。测试版发布工具仍需要独立的运行绑定和受管物料。
4. `--snapshot` 核对 [本版参考值](../build/release-reference.json)。比较目录时，对按相对路径排序的文件逐一生成 `SHA256  相对路径` 行，再对包含换行的完整清单计算 SHA-256。源码改动后可先不带该开关构建，确认变更后再更新对应参考值。

只需复核此前构建的输出时运行 `python3 -IB scripts/check-build.py "$OUT" --snapshot`。构建目录中会出现依赖、内部文件和临时数据，请始终把它放在 Git 仓库之外。

## 跟进上游

`native/upstream` 已包含适配改动，日常构建直接使用。查阅 [42 文件增量](../patches/orca-1.4.310-team.patch) 和 [各文件摘要](../build/upstream-changes.json) 可以定位原版差异。

需要独立重放时，在仓库外的空目录解开 `kit/source/orca.tar.zst` 与 `kit/source/cli-upstream-inputs.tar.zst`，两者放在同一目录。将 `PATCH` 设为本仓库补丁的绝对路径，在解开的原版目录运行 `git apply -p2 --check "$PATCH"`，成功后再执行 `git apply -p2 "$PATCH"`。请勿在已适配的源码上重复应用。
