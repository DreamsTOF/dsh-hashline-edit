# msys_bash 根因治理实施设计（方案 B：MSYS2 + 统一命令适配层）

Status: Implemented（2026-12-28；ADR-0038；实施结果与验证见第 12 节）
Date: 2026-12-26
Owner: dsh-hashline-edit

## 1. 背景与目标

### 1.1 实测问题（证据）

- 1207 个会话、28,856 次 `msys_bash` 调用、1,578 次失败（5.47%）；最近一周 7.21%。
- 失败构成：`exit:1` 1003、`exit:2` 197、`isError` 173、`ERROR` 89、`exit:127` 29、`TIMEOUT` 22。
- 工具/环境类失败（可修）：`INVALID_ARGS` 约 124 次（timeoutMs 90、timeout 20、timeout_ms 5、timeouteMs 1、workdir `/tmp`/`/cygdrive/f` 4 等）；`command not found`：unzip 56、diff 55、cmp 23、xxd 6、redis-cli 5、corepack 4；bash 语法/引号错误约 80+ 次；PowerShell-in-bash 721 次中 84 次失败（11.65%，基线 2.1 倍）。
- 静默质量问题：1,402 次调用（4.9%）输出含 U+FFFD 乱码；WinError 乱码 36 次；psql `invalid byte sequence` 42 次。
- 路径误解析：`node`/`python` 把 `/d/dsh-pulgn` 解析为 `D:\d\dsh-pulgn`（该影子目录真实存在：`.tmp` 2026-12-15、`dsh-remote-deploy` 2026-11-27）；`rg`/`git` 对 `/d/...` 直接失败；`node /c/Users/...` 报 `Cannot find module 'C:\c\Users\...'`。
- 能力边界：721 次 bash 内 powershell 的用途：进程 274、网络/端口 156、其他 142、文件/启动进程 87、注册表 26、服务/计划任务 20、Web 16；1,578 次失败中仅 71 次（4.5%）紧邻下一步调用 powershell，5 步内 158 次（10.0%）。
- 宿主现状：`compact-batching` preset 在 win32 禁用 `@deepseek-ai/dsh-tool-bash` 且未挂 `@deepseek-ai/dsh-tool-pwsh`；618 个 compact-batching 会话里只有 1 个出现过 pwsh 工具调用。宿主 `dsh-base` 已有 win32 的 `pwsh-sandbox` 与 `shell-env`，standard/ptc preset 已挂 `tool-pwsh`；该遮蔽的解除由另一个插件负责，不在本次改动范围（见 3.5）。

### 1.2 目标

1. 让 MSYS2 bash 在编程场景（文件、git、构建、测试、包管理、脚本）达到接近 99% 的 pwsh 平替：路径、编码、缺失命令、参数 schema、引号/语法摩擦全部治理。
2. 让 Windows 系统管理（进程、端口、服务、注册表、计划任务）走宿主原生 `pwsh` 工具；`msys_bash` 内的 `powershell` 调用由适配器改写为 `pwsh`（PowerShell 7），提示词不再承担路由说明；宿主原生 pwsh 的遮蔽解除由另一个插件处理。
3. 所有修复可观测、可回滚、可回归：新增指标与 replay 验证，保留 kill switch。

### 1.3 非目标

- 不把 MSYS2 换成 WSL2/Docker（用户已选方案 B）。
- 不翻译/模拟 bash 与 PowerShell 方言；不实现 bash→pwsh 编译器。
- 不改变 `msys_bash` 的 job/approval/sandbox 生命周期契约，只在其上增加适配层。
- 不修改全局用户 PATH/系统环境；PATH 整理只作用于子进程 env。

## 2. 架构总览

```text
model → msys_bash(args)
  → [ArgNormalizer]      参数归一化：timeout 别名、workdir 解析、未知参数诊断
  → [CommandPlanner]     命令解析：分段/引号/heredoc → 识别可执行文件 → 路径改写计划 → PowerShell 检测
  → [EnvBuilder]         msysEnv + 编码环境变量 + 受控 PATH + shim 目录 + HOME + proxy overlay
  → [Executor]           vendored msys-bash：sandbox.confine / jobs / approval / spawn
  → [ByteCollector]      stdout/stderr 原始字节采集：tail + spill + readFrom（job 预览兼容）
  → [OutputDecoder]      UTF-8 严格 → GBK/UTF-16 回退 → 统一 UTF-8 文本
  → [Renderer]           现有 render + 编码/路径/PowerShell 提示 + 退出码/超时标记
```

边界与所有权：

- `dsh/msys/**`（本仓库自有）：解析器、路径映射、可执行分类、环境构建、字节采集/解码、shim 生成、适配器编排。
- `vendor/compact-batching/lib/msys-bash.js`（vendored）：只增加少量 hook 调用点与 `timeoutMs` 参数；保留 sandbox/job/approval/spill 原有逻辑。
- `dsh/compact-tools.ts`：把适配器挂到 `liveConfig`，保留 `bashProxyEnv` 的 live getter 模式。
- 宿主原生 `pwsh` 工具：其遮蔽解除由另一个插件在 `dsh-compact-batching` 中处理，不在本次改动范围；本仓库不实现 pwsh 工具，也不修改 `dsh-compact-batching` 的任何文件。
- `vendor/compact-batching/prompts/msys-bash-tool.md`：精简为 bash 形态的短描述（约 650 字节，原 2925 字节的 1/3 以内）；Windows 处理规则全部由适配器内部承担，不写进提示词。

## 3. 核心设计

### 3.1 参数归一化（ArgNormalizer）

- 新增可选参数 `timeoutMs`（正整数）：作为前台 await/promote 阈值，clamp 到 `[1000, 600000]`；默认仍为 `promoteAfterMs`（30000）。
- 静默接受兼容别名 `timeout`、`timeout_ms`（映射到同一语义）；`timeouteMs` 这类拼写错误不做别名，但在错误信息中给出可用键。
- 未知参数仍拒绝，但错误信息列出 accepted keys 并提示 `timeoutMs` 的语义；这直接消灭 116 次 `INVALID_ARGS`。
- `run_in_background: true` 时忽略 `timeoutMs`（后台无超时）。
- `description` 保持可选；空 `command` 返回 `INVALID_ARGS: command is required`；`command` 为非字符串时先归一化再校验，避免 `.trim()` 崩溃。
- `workdir` 解析（见 3.2.5）：接受 `/d/x`、`D:/x`、`D:\x`、`/cygdrive/d/x`、`/tmp`、`/home/...`、`/usr/...`、相对路径；不存在的目录在 spawn 前返回清晰 `INVALID_ARGS`。

### 3.2 路径适配（CommandPlanner + PathMap）

#### 3.2.1 决策：保留 `MSYS_NO_PATHCONV=1` 与 `MSYS2_ARG_CONV_EXCL=*`

- 不恢复 MSYS runtime 的全局参数转换：它会误改 URL、正则、单字母开关（如 `taskkill /F`），且 ADR-0001 已记录 sandbox 路径映射风险。
- 改为在 JS 层做**命令感知**的显式转换：转换发生在 `sandbox.confine(argv, ...)` 之前，sandbox 仍能看到最终 argv 并重写。
- 已实测：MSYS 工具接受 Windows 形式路径（`ls D:/...`、`cd D:/...`、`cat D:/...`、`grep ... D:/...` 均可用），因此把 Windows 形式作为跨工具通用形式是安全的。

#### 3.2.2 命令解析器（`dsh/msys/command-parser.ts`）

- 覆盖 bash 语法：单引号、双引号、反斜杠转义、`$'...'` ANSI-C、管道 `|`、`||`、`&&`、`;`、`&`、换行、重定向 `>`/`>>`/`<`/`<<<`、heredoc `<<`/`<<-`、命令替换 `$(...)`/反引号、进程替换 `<( )`/`>( )`、变量赋值前缀。
- 输出 `SimpleCommand[]`：`{ executable, args: Word[], redirects, envAssignments, span, nestedCommands }`；每个 Word 记录原始文本、去引号后的值、是否含变量/命令替换、引号类型。
- 解析失败（复杂语法）时 fail-open：不做任何改写，仅记录 warning；绝不破坏原命令。
- 递归处理 `bash -c '...'`/`sh -c '...'` 的脚本字符串（深度上限 3）；`env`/`command`/`exec`/`time`/`nohup` 等包装器剥离后识别真实可执行文件。

#### 3.2.3 可执行文件分类（`dsh/msys/windows-tools.ts`）

分类规则（按优先级）：

1. bash 内建/函数/别名/保留字 → MSYS，不改写。
2. 按当前子进程 `PATH`（Windows 形式，分号分隔）解析可执行文件：
   - 落在 vendored MSYS2 前缀内（`<prefix>/usr/bin` 等）→ MSYS 工具，不改写。
   - 落在前缀外且扩展名为 `.exe`/`.cmd`/`.bat`/`.com` → Windows 原生工具，改写路径参数。
   - 解析不到 → 未知，不改写（fail-open）。
3. 静态兜底表（用于 PATH 解析失败或包装器场景）：Windows 原生：`node`、`npm`、`npx`、`pnpm`、`python`、`python3`、`py`、`rg`、`git`、`java`、`javac`、`jar`、`mvn`、`psql`、`pg_dump`、`pg_restore`、`docker`、`gcc`、`g++`、`cmake`、`ninja`、`patch`、`zip`、`ssh`、`scp`、`dotnet`、`cargo`、`rustc`、`go`、`gh`、`ffmpeg`、`magick`、`powershell`、`pwsh`、`cmd`、`tasklist`、`taskkill`、`netstat`、`sc`、`reg`、`where`、`winget`；MSYS：`ls`、`cat`、`sed`、`awk`、`grep`、`find`、`xargs`、`tar`、`gzip`、`zstd`、`curl`、`sort`、`head`、`tail`、`cut`、`tr`、`wc`、`tee`、`mkdir`、`rm`、`cp`、`mv`、`chmod`、`diff`（补入后）、`unzip`（补入后）、`cmp`（补入后）、`make`（补入后）。
4. 分类结果按 `(PATH 哈希, 名称)` 缓存；每个命令一次 `fs.existsSync` 探测即可。

#### 3.2.4 路径改写规则（`dsh/msys/path-map.ts`）

对每个 Windows 原生工具的每个参数（Word）：

- 只改写「路径形态」参数：
  - `^/([A-Za-z])/` 且该盘符存在（预探测 `A:`..`Z:`）→ `X:/...`；
  - `^/cygdrive/([A-Za-z])/` → `X:/...`；
  - `^/(tmp|home|usr|etc|var)(/|$)` → `<prefix>/<root>/...` 的 Windows 形式；
  - `^/` 且不是上述形式（如 `/F`、`/PID`、`/api/...`）→ 不改写；
  - 含 `=` 的参数（如 `-Dmdep.outputFile=/c/...`、`--file=/d/...`）→ 只在 `=` 后的值部分应用上述规则；
  - 工具特定的前缀参数：`gcc/g++` 的 `-I`/`-L`/`-isystem`/`-include`，`java/javac` 的 `-cp`/`-classpath`，`psql` 的 `-f`，`git` 的 `-C`/`--git-dir`/`--work-tree`/`--file`，`docker` 的 `-v`/`--volume` 主机侧（冒号前）——独立参数或 `=` 形式都处理；
  - 以 `:` 分隔的路径列表（classpath）按段处理：段以 `^/[A-Za-z]/` 开头才转换，含盘符的 `C:/...` 段保持；
  - 环境变量赋值（`FOO=/d/bar node ...`）的值按同一路径规则转换；
  - URL（`http://`、`https://`、`file://`、`git@`）永不改写；
  - 内联代码参数（`node -e`、`python -c`、`python -` 的 heredoc、`java -cp` 外的类名、`powershell -Command`、`cmd /c`）不改写内容；检测到其中的 POSIX 盘符路径时记录 warning/hint（见 3.2.6）。
- 引号处理：改写只在去引号后的值上进行，再按原引号风格重写；若 Word 含变量/命令替换（`$VAR`、`$(...)`），只在「确定是路径」时改写展开后的结果（解析器可给出静态部分），否则 fail-open 不改写。
- 重定向目标由 bash 自己处理，不改写（MSYS bash 接受 `/d/...` 与 `D:/...` 两种）。
- 安全测试集（必须 0 改写）：`/F`、`/PID`、`/api/users`、`/foo/bar`（A: 不存在时）、`http://host/a/b`、`s|/d/foo|bar|`、`grep '/d/foo' file`、`taskkill /F /PID 1`、`/dev/null`、`/proc/...`。

#### 3.2.5 workdir 解析

- 复用 `PathMap`：`/d/x`、`D:/x`、`D:\x`、`/cygdrive/d/x` → `D:/x`；`/tmp` → `<prefix>/tmp`；`/home/...`、`/usr/...`、`/etc/...`、`/var/...` → `<prefix>/...`；`/` → `<prefix>`。
- 相对路径基于会话当前目录解析；解析后 `statSync` 必须是目录，否则返回 `INVALID_ARGS: workdir ... is not a directory`（附可用形式提示）。
- 这样 `/tmp`、`/cygdrive/f/...` 不再被拒；`D:\d\...` 影子路径的入口也被堵住。

#### 3.2.6 内联代码与 PowerShell 提示

- 不改写内联脚本内容（安全第一）；在 render 末尾追加一行提示：
  - `[hint: inline script uses POSIX path /d/...; use D:/... or $(pwd -W) for Windows-native interpreters]`（仅在检测到内联代码且含 `^/[A-Za-z]/` 时）；
  - `[hint: powershell rewritten to pwsh (PowerShell 7); ...]`（`powershell` 被改写为 `pwsh` 时）、`[hint: powershell kept as Windows PowerShell 5.1 because pwsh (PowerShell 7) is not on PATH; ...]`（PATH 解析不到 `pwsh`、保持原命令时）、`[hint: pwsh invoked inside bash; ...]`（仅调用 `pwsh` 时）。
- 提示只在必要时出现，避免每次调用增加 token。

#### 3.2.7 PowerShell 改写（`powershell` → `pwsh`，2026-12-29 追加）

- 实测：MSYS2 bash 里 `powershell` 解析到 `C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`（5.1 Desktop），`pwsh` 解析到 Store 版 `pwsh.exe`（7.x Core）。
- 规则：工具词为 `powershell` / `powershell.exe`（含带路径、带引号、`env`/`command`/`time`/`timeout` 包装器、`bash -c` 与 `$(...)` 内）且子进程 PATH 能解析到 `pwsh` 时，把可执行词改写为 `pwsh`；参数按 `pwsh` 规则处理。`pwsh` 本身、动态词（`$PS`）、参数位置的 `powershell`（如 `where powershell`）与 `cmd /c` 内联脚本不改写。
- 可用性检查与 `pwsh` 所在 PATH 一致（`resolveOnPath` 用 `lstatSync`，Store 的 app execution alias 是 reparse point，`existsSync` 会因目标 ACL EACCES 返回 false）；解析不到 `pwsh` 时 fail-open 保留原命令并给出 5.1 提示。

### 3.3 环境与 PATH（EnvBuilder，`dsh/msys/env.ts`）

#### 3.3.1 编码环境变量（按工具域，不改变文件默认编码）

| 变量 | 值 | 作用 | 风险控制 |
| :--- | :--- | :--- | :--- |
| `PYTHONIOENCODING` | `utf-8` | Python stdout/stderr 改 UTF-8（实测有效） | 不用 `PYTHONUTF8=1`，避免改变 `open()` 默认文件编码；`PYTHONUTF8` 作为可选配置 |
| `LC_MESSAGES` | `C` | gettext 工具（psql 等）输出英文 ASCII（实测 psql 乱码消失） | 保留 `LC_CTYPE=C.UTF-8`，中文文件名/路径处理不受影响 |
| `PGCLIENTENCODING` | `UTF8` | psql 客户端编码与 UTF-8 数据库一致 | 数据库非 UTF-8 时可通过配置覆盖 |
| `MAVEN_OPTS` | 追加 `-Dfile.encoding=UTF-8 -Dstdout.encoding=UTF-8 -Dstderr.encoding=UTF-8` | Maven/JVM 输出 UTF-8 | 保留原有 `MAVEN_OPTS`；不用 `JAVA_TOOL_OPTIONS`/`JDK_JAVA_OPTIONS`（会打印 Picked up 提示污染 stderr） |
| `PYTHONUNBUFFERED` | 可选 `1` | 长任务实时输出 | 默认不开，避免行为变化 |

- PowerShell：宿主 `dsh-pwsh-local` 已内置 UTF-8 preamble；bash 内调 powershell 由原始字节解码兜底 + 提示改用 `pwsh` 工具。
- 保留现有 `MSYS_NO_PATHCONV=1`、`MSYS2_ARG_CONV_EXCL=*`、`NO_COLOR=1`、`TERM=dumb`、`PAGER=cat`、`GIT_PAGER=cat`。
- 保留 `HOME`/`USERPROFILE` 固定到真实 profile（现有逻辑）与 `bashProxyEnv` overlay（合并顺序：msysEnv → HOME → sandbox runtime env → proxy overlay → adapter env；adapter 只 prepend PATH、设置上述变量，不覆盖 sandbox runtime 的关键项）。

#### 3.3.2 PATH 整理（子进程内，不改全局）

最终 PATH = `[shimDir, root/bin] + ambient PATH（去重、去冲突项）`：

- 去掉/降级冲突项：`D:\WINDOWS.X64_193000_db_home\bin`（Oracle 的 `zip`）、`C:\msys64\mingw64\bin`（另一套 MSYS2/Cygwin 树）、`AppData\Local\Microsoft\WindowsApps` 中的 `python3` stub（用 shim 覆盖，保留该目录以免影响 `pwsh`/`winget`）。
- 保留：Git for Windows、node/npm/pnpm、re-tools python、JDK/Maven、psql、rg、jq、Strawberry gcc/patch、Windows 系统工具。
- 不在本次改动中删除任何用户 PATH 项；仅子进程 env 过滤，配置项 `msysPathDeny` 可选覆盖。

#### 3.3.3 缺失命令补齐（`dsh/msys/shims.ts`）

两条路径，优先真实二进制，shim 作为立即落地：

| 命令 | 首选（payload 扩展） | 立即可用 shim |
| :--- | :--- | :--- |
| `unzip` | MSYS2 `unzip` 包 | 包装已存在的 `bsdtar`：`-o -q -d -p -l` 映射到 `bsdtar -xf/-xOf/-tf`；不支持的 flag 返回清晰错误 |
| `diff` | MSYS2 `diffutils`（diff.exe） | 包装 `git diff --no-index`（支持 `-u`/`-q`/`--`/`-w`/`-B` 的常见组合）；退出码 0/1/2 对齐 |
| `cmp` | diffutils（cmp.exe） | Node 小脚本逐块比较；退出码 0/1/2；支持 `-s`/`-l` 常用形式 |
| `make` | MSYS2 `make` 包 | 无可靠 shim；缺失时给出明确安装/替代提示（`mingw32-make` 若存在则转发） |
| `xxd` | MSYS2 `xxd`（vim/xxd 包） | 包装 `od`/`hexdump` 的 `-p`/`-r`/`-l` 常用形式 |
| `python3` | 无需 payload | shim 目录放 `python3`（POSIX 脚本，exec 真实 python）与 `python3.cmd`；`python3 --version` 不再走 WindowsApps stub（退出码 49） |
| `redis-cli` | 可选 payload | 缺失时提示用 `docker exec <redis> redis-cli` |
| `corepack` | 可选 | 缺失时提示用 `pnpm` |

- shim 目录：`<dshHome>/dsh-compact-batching/msys-shims/<shim-set-version>/`，首次使用原子生成；内容哈希决定版本，旧目录可回收。
- payload 扩展（`DreamsTOF/dsh-msys2-runtime` release + `manifest.json`）：把 unzip/diff/cmp/make/xxd/zip 的真实 exe 加入归档；这是独立发布物，实施时先 shim、后切真实二进制（shim 保留为 fallback）。
- 新增 `scripts/build-msys-shims.mjs`（或直接由 `shims.ts` 在运行时生成），避免手工维护二进制。

### 3.4 编码根治（ByteCollector + OutputDecoder）

#### 3.4.1 为什么不能只靠 host 的 collect 模式

- 宿主 `dsh-subprocess-local/src/output.ts` 用 `Buffer.toString('utf8')` 解码（269/310 行），GBK 字节直接变成 U+FFFD，原始字节丢失，事后无法恢复。
- `dsh-subprocess` 的 `SubprocessOutputMode` 支持 `'pipe'`（`spawn.ts` 已实现：`stdout: 'pipe'` 暴露原始 `Readable`）。
- 因此把 `msys_bash` 的 `spawnSpec` 改为 `stdout: 'pipe'`、`stderr: 'pipe'`，由 `dsh/msys/collector.ts` 采集原始字节并解码；保留 spill、tail、lossy、readFrom 语义。

#### 3.4.2 ByteCollector 契约

- `push(chunk: Buffer)`：累计总字节；保留尾部 `maxBytes`；同时写 spill 文件（超过 `spill.maxBytes` 丢弃 spill）。
- `seal()`：进程结束后固化；spill 保留路径。
- `readFrom(fromByte)`：返回 `{ text, nextOffset, lossy, spillPath }`；`fromByte` 是流内绝对字节偏移；若已滑出尾部窗口则 `lossy=true`，返回整个保留尾部；`nextOffset` 为当前总字节。
- 解码：`decodeBytes(buf)`：
  1. BOM 检测：UTF-8 BOM 去掉；UTF-16LE/BE BOM → 对应解码（修复 `wsl.exe`/部分 Windows 工具）；
  2. `TextDecoder('utf-8', { fatal: true })` 成功 → 返回；
  3. 失败 → `TextDecoder('gbk', { fatal: true })` 成功 → 返回并标记 `encoding='gbk'`；
  4. 仍失败 → UTF-8 非严格解码 + `encoding='mixed'`，并追加 `[output contains undecodable bytes]` 提示（保留现有提示语义）。
- 多字节边界：增量读取（job 预览）用 `TextDecoder` 流式或保留不完整尾字节到下一次；最终 `readFrom(0)` 必须完整。
- job 集成：`executeForeground`/`executeBackground` 的 job output reader 改用 collector 的 `readFrom`；`recordSpills` 记录我们的 spill 路径（保留现有 spill ledger 行为）。
- 输出 schema 增加可选字段 `encoding?: 'utf-8' | 'gbk' | 'utf-16le' | 'utf-16be' | 'mixed'`；`render` 仅在非 `utf-8` 时追加一行 `[output decoded from <encoding>]`（env pins 生效后应极少出现）。

#### 3.4.3 降级策略

- 若 M0 spike 发现 `'pipe'` 模式在 Windows sandbox/confine 或 job registry 下不可用：退回 host collect 模式，保留 env pins；同时为 `javac`/未知 Windows 工具提供可选 `transcode` 包装（Node 子进程），并明确记录未根治的残余项。

### 3.5 宿主原生 pwsh 工具（解除遮蔽，不在本次改动范围）

- 根因：宿主 `dsh-compact-batching` preset 在 d12a3be 版本原本包含 `tool-pwsh`（`disabled: !!js process.platform !== 'win32'`，与宿主 standard/ptc preset 对齐）；acf4d2a 引入 `msys_bash` 时移除了该条目，导致 compact-batching 在 win32 上只剩 `msys_bash`，模型只能在 bash 字符串里拼 `powershell -Command`。
- 修复方式（由另一个插件负责，不在本次改动范围）：由其解除对宿主原生 `tool-pwsh` 的遮蔽（在 `dsh-compact-batching/preset/compact-batching.yml` 恢复与宿主 standard/ptc preset 一致的 `tool-pwsh` 条目）；本仓库不自己实现 pwsh 工具，不在 preset 之外自注册任何 pwsh 工具或 shell 后端，也不修改 `dsh-compact-batching` 的任何文件。
- 归属与范围：该遮蔽解除由另一个插件负责，**不在本次 `dsh-hashline-edit` 改动范围内**；本插件不实现 pwsh 工具，也不修改 `dsh-compact-batching` 的任何文件（含 preset、`tool-catalog.js`、`batching-guidance.md`）。
- 本仓库只负责 `msys_bash` 的描述保持为 bash 工具本身；`powershell`/`powershell.exe` 由适配器改写为 `pwsh`，不再在提示词里写 PowerShell 路由说明：
  - 系统管理仍可用宿主原生 `pwsh` 工具；
  - 旧会话里的 `powershell -Command` 照常执行（适配器改写为 `pwsh`，解析不到 `pwsh` 时保留原命令并给出 5.1 提示）。
- 本仓库不新增 pwsh 工具，因此不修改 `dsh/shell-hook.ts`；宿主原生 pwsh 工具的 shell view 行为沿用宿主既有实现。

### 3.6 输出渲染与 schema

- `msys_bash` 参数 schema：新增可选 `timeoutMs`（描述其 await/promote 语义）；`description` 保持可选；`workdir` 描述补充 `/d/x`、`/tmp`、`/cygdrive/d/x` 与 Windows 形式。
- `BASH_OUTPUT_SCHEMA` 增加可选 `encoding` 与 `hints`；保持 `additionalProperties: false`；旧调用方不受影响。
- `render`：现有 stdout/stderr/truncation/exit code/error 行不变；按需追加：
  - `[output decoded from gbk]`（仅回退时）；
  - `[hint: ...]`（内联 POSIX 路径、bash 内 powershell）；
  - 保留 `[output contains bytes that are not valid UTF-8...]` 作为最后兜底。
- `dsh/output-denoise.ts`：新字段均为可选，现有 denoise 逻辑无需改动（实测未修改）。

### 3.7 工具描述与 guidance（`vendor/compact-batching/prompts/msys-bash-tool.md`）

描述是一份普通的 bash 工具说明（约 650 字节，≤ 原 2925 字节的 1/3）：

- 说明这是 Windows 上的 MSYS2 Bash，每次调用新 shell，传 `workdir` 而非 `cd`；
- `$DSH_*` 环境变量、`description` 参数、`run_in_background` 与完成通知（不轮询）；
- sandbox 拒绝不换路重试；删除/移动前核对解析后的绝对路径；`${VAR:?}` 守卫。
- 路径转换、UTF-8/GBK 解码、缺失命令 shim、`powershell` → `pwsh` 等全部是适配器内部规则，不写进提示词，agent 无需知道。

## 4. 改动文件清单

| 文件 | 改动 | 说明 |
| :--- | :--- | :--- |
| `dsh/msys/index.ts` | 新增 | 适配器出口（仅导出 `createMsysAdapter`） |
| `dsh/msys/adapter.ts` | 新增 | 编排 `createContext`/`resolveTimeoutMs`/`resolveWorkdir`/`planCommand`/`buildEnv`/`createCollector`/`decodeOutput`/`renderHints` |
| `dsh/msys/command-parser.ts` | 新增 | bash-lite 解析器（命令/Word/重定向/heredoc/嵌套） |
| `dsh/msys/path-map.ts` | 新增 | POSIX↔Windows 路径映射与 `PathContext` |
| `dsh/msys/windows-tools.ts` | 新增 | 可执行分类、内联代码/flag 表、PATH 解析 |
| `dsh/msys/env.ts` | 新增 | 编码环境变量、PATH 整理、HOME/proxy 合并 |
| `dsh/msys/encoding.ts` | 新增 | UTF-8/GBK/UTF-16 检测与解码 |
| `dsh/msys/collector.ts` | 新增 | 原始字节 tail+spill 采集与 `readFrom` |
| `dsh/msys/shims.ts` | 新增 | shim 目录物化（unzip/diff/cmp/python3/xxd/make） |
| `dsh/compact-tools.ts` | 修改 | 创建适配器并挂到 `liveConfig.msysAdapter`（live getter） |
| `dsh/index.ts` | 修改 | 新增 `msysAdapter` 开关（默认 true，volatile，row config），resolver 与 live getter 接入 |
| `dsh/output-denoise.ts` | 未改动 | 新字段均为可选，现有 denoise 逻辑无需变更 |
| `vendor/compact-batching/lib/msys-bash.js` | 修改 | 调用 adapter hooks；新增 `timeoutMs` 参数/别名；workdir 解析；pipe 采集；render hints；schema 可选 `encoding`/`hints` |
| `vendor/compact-batching/lib/preset-tools.js` | 未改动 | adapter 经 `liveConfig.msysAdapter` 传入，无需透传改动 |
| `vendor/compact-batching/prompts/msys-bash-tool.md` | 重写 | 精简为 bash 形态短描述（约 650 字节）；不暴露内部处理规则 |
| `vendor/compact-batching/vendor/msys2/manifest.json` + release 归档 | 未改动 | 本次只落地 shim；真实二进制扩展留作后续独立发布 |
| `test/msys/*.test.ts` | 新增 | `path-map` / `command-parser` / `windows-tools` / `encoding` / `collector` / `env` / `shims` / `adapter` / `msys-bash-adapter` / `real-msys`（`MSYS_REAL_TEST=1` 门控） |
| `scripts/replay-msys-adapter.mjs` | 未新增 | 历史语料 replay 与修复后指标对比留作后续（见第 12 节） |
| `docs/spec/msys-bash-root-fix.md` | 新增 | 本设计 |
| `docs/spec/README.md` | 修改 | 目录索引加入本 spec |
| `docs/adr/0038-msys-bash-command-adapter.md` | 新增 | 记录关键决策（保留 MSYS_NO_PATHCONV、命令感知转换、pipe 采集、timeoutMs 回归、宿主原生 pwsh 路由文案、非目标） |
| `CHANGELOG.md`、`README.md`、`dsh/README.md`、`GLOSSARY.md` | 修改 | 版本说明、十键配置面（新增 `msysAdapter`）、工具行为 |

> 宿主原生 `pwsh` 的遮蔽解除（`dsh-compact-batching` 的 preset、`tool-catalog.js`、`batching-guidance.md`）由另一个插件负责，不在本次改动范围。
## 5. 实施里程碑（顺序与退出标准）

### M0 技术验证（0.5–1 天）

- Spike 1：`subprocess.spawn` 使用 `stdout:'pipe'`/`stderr:'pipe'`，在真实 msys_bash 路径下验证 raw 字节、job reader、spill、sandbox.confine（read-only/workspace-write/full）。
- Spike 2：在已解除 `tool-pwsh` 遮蔽的环境中，验证 compact-batching 会话里宿主原生 `tools.pwsh` 可用、shell-hook 行为、prompt 注入（遮蔽解除由另一个插件负责，不在本次改动范围）。
- Spike 3：验证 `LC_MESSAGES=C` + `PGCLIENTENCODING=UTF8` 对真实 psql；`PYTHONIOENCODING=utf-8` 不改变文件编码；`MAVEN_OPTS` 对 mvn 输出。
- Spike 4：验证 `TextDecoder('gbk')` 在宿主 Node 版本可用（本机已验：可用）。
- 产出：验证记录与风险结论；若 pipe 模式不可用，按 3.4.3 降级。

### M1 适配层骨架 + 参数归一化（1–2 天）

- 新建 `dsh/msys/` 模块骨架与类型；接入 `dsh/compact-tools.ts` 与 `dsh/index.ts` 的 `msysAdapter` 开关。
- 实现 `timeoutMs`/别名、workdir 解析、未知参数诊断；`msys-bash.js` 增加 hook 调用点。
- 测试：参数表驱动测试（含历史 116 次 timeout 调用形态）。退出标准：`INVALID_ARGS` timeout 类用例全绿。

### M2 路径适配（2–3 天）

- 实现 parser、classifier、path-map、plan；接入 `msys-bash.js` 的 argv 生成前。
- 测试：解析器/映射/分类/安全不改写集；用历史会话命令做 dry-run replay，输出转换计划与误判审查。
- 退出标准：`node /d/...`、`python /c/...`、`rg /d/...`、`git -C /d/...`、`mvn -D...=/d/...` 真实成功；安全集 0 改写；无新影子目录。

### M3 编码与原始字节采集（2–3 天）

- 实现 `ByteCollector`、`decodeBytes`；`msys-bash.js` 切 pipe 模式并适配 job/spill；env pins 接入。
- 测试：UTF-8/GBK/UTF-16/BOM/混合/分块边界；tail/spill/lossy/readFrom 对齐 host 语义；job 预览。
- 退出标准：`python`、`psql`、`javac`、`powershell` 中文输出可读；U+FFFD 在测试语料中为 0（除真正二进制/未知编码）；job/spill 回归全绿。

### M4 PATH 整理与缺失命令（1–2 天）

- 实现 `env.ts` 的 PATH 整理与 `shims.ts`；生成 shim 目录；`python3` 不再走 stub。
- 测试：PATH 顺序、冲突项过滤、shim 生成幂等、unzip/diff/cmp/xxd/python3 行为；真实命令回归。
- 退出标准：历史缺失命令调用全部可执行；`python3 --version` 返回真实版本；无全局环境改动。

### M5 guidance 与路由说明（0.5–1 天）

- 重写 `vendor/compact-batching/prompts/msys-bash-tool.md`：只保留 bash 工具本身（fresh MSYS2 Bash、`workdir`、`$DSH_*`、后台任务、sandbox/删除安全），不写路径/编码/shim/PowerShell 等内部规则；`dsh/msys/adapter.ts` 的 `renderHints` 提供 bash 内 powershell 与内联 POSIX 路径的 render hint。
- 不实现 pwsh 工具、不改 `dsh-compact-batching`；宿主原生 `tool-pwsh` 的遮蔽解除由另一个插件负责，不在本次范围。
- 测试：不锁定提示词/描述文本；`dsh/msys-bash-guidance.test.ts` 与 `dsh/tools/native-descriptions.test.ts` 等文本 pin 测试已按用户决定删除，行为由 `test/msys/adapter.test.ts` 与真实 payload 探针覆盖。
- 退出标准：`msys_bash` 描述覆盖上述要点且既有 guidance 测试保持通过；系统管理任务被引导到宿主原生 `pwsh` 工具；bash 内 powershell 计数下降。

### M6 指标、回归、文档与发布（1–2 天）

- 接入适配器指标（转换次数、编码回退、提示、耗时）；更新 README/CHANGELOG/ADR；跑完整 verify。
- 用 replay 脚本对比修复前后指标；输出回归报告。
- 退出标准：见第 6 节验收指标；`pnpm run verify`、`pnpm run build`、`pnpm run test:win` 全绿。

## 6. 验证与回归计划

### 6.1 单元测试（`test/msys/`）

- `command-parser.test.ts`：引号/转义/`$'...'`/管道/重定向/heredoc/命令替换/进程替换/嵌套 `bash -c`/解析失败 fail-open。
- `path-map.test.ts`：盘符存在性、`/cygdrive`、`/tmp`、`/home`、`/usr`、相对路径、`=` 参数、路径列表、URL/正则/单字母开关不改写。
- `windows-tools.test.ts`：PATH 解析分类、静态表、包装器剥离、内联代码 flag 表、缓存。
- `encoding.test.ts`：UTF-8/GBK/UTF-16 BOM/混合/非法字节/分块边界。
- `collector.test.ts`：tail 截断、spill、lossy、readFrom 偏移、多字节边界、job 增量读取。
- `env.test.ts`：编码变量、PATH 整理、HOME、proxy 优先级、sandbox runtime env 保留。
- `shims.test.ts`：shim 目录物化、幂等、unzip/diff/cmp/xxd/python3 行为与退出码。
- `adapter.test.ts`：timeout 别名、workdir、路径转换、提示、fail-open；`msys-bash-adapter.test.ts`：fake ctx/subprocess 集成（argv/stdio/cwd、GBK 解码、job reader、hints、kill switch 回到 legacy collect 模式）。

### 6.2 集成与真实回归

- Fake ctx/subprocess 集成测试：断言最终 argv/env/stdio、job readers、render 文本、output schema（`test/msys/msys-bash-adapter.test.ts`）。
- 真实 payload 探针（本次已加）：`MSYS_REAL_TEST=1 MSYS_REAL_BASH=<prepared payload>/usr/bin/bash.exe pnpm exec vitest run test/msys/real-msys.test.ts`。
- Windows 真实测试（`MSYS_REAL_TEST=1` 门控，加入 `vitest.config.windows.ts` 或独立套件）：
  - 路径：`node -e "fs.existsSync('D:/dsh-pulgn')"`、`node /d/...`、`python /c/...`、`rg /d/...`、`git -C /d/...`、`mvn -D...=/d/...`（轻量替代）。
  - 编码：`python -c "print('中文')"`、`psql` 错误消息、`javac` 错误消息、`powershell` 输出。
  - 命令：`unzip -l`、`diff`、`cmp`、`xxd`、`python3 --version`。
  - 沙箱：read-only/workspace-write/full 三种模式下 pipe 采集、confine、escalation。
  - pwsh：在已暴露宿主原生 `pwsh` 工具的会话中调用 `tools.pwsh`（遮蔽解除由另一个插件负责，非本次改动）。

### 6.3 历史语料 replay

- `scripts/replay-msys-adapter.mjs`：从 `~/.dsh/sessions` 提取 msys_bash 命令（可按工作区/时间过滤），dry-run 输出：
  - 每条命令的可执行分类、路径转换列表、跳过原因、警告；
  - 聚合：转换覆盖率、误判清单（必须人工审阅并加入安全集）；
  - 可选 `--execute` 在临时工作区真跑选定子集（node/python/rg/git/unzip/diff），对比修复前后。
- 回归基线（本次实测，2026-12-26）：
  - 调用 28,856；失败 1,578（5.47%）；U+FFFD 1,402（4.9%）；timeout 参数错误 116；unzip/diff/cmp/xxd 缺失调用 140；bash 内 powershell 721（84 失败，11.65%）；pwsh 工具在 compact-batching 会话仅 1 个会话出现。
- 目标（同一语料/同一时间窗口，修复后重新采集）：
  - timeout 参数错误：116 → 0；
  - `command not found`（unzip/diff/cmp/xxd/python3）：约 140 → < 10；
  - U+FFFD 调用占比：4.9% → < 0.2%；
  - 路径类失败（`node /c/...`、`rg /d/...`、`git -C /d/...`、影子目录）：→ 0，且 `D:\d\...` 不再新增；
  - bash 内 powershell 调用：721 → 下降 ≥ 50%（系统管理迁到 pwsh 工具）；其失败率 11.65% → < 5%；
  - 工具/环境归因失败（INVALID_ARGS、缺失命令、语法/引号、超时/中止、PowerShell 转义）：≥ 80% 消除；
  - 整体失败率 5.47% → ≤ 4.2%（剩余为任务本身失败：编译、SQL、测试、git hook 等）；
  - 适配器单次开销 p95 < 5 ms；prompt 描述长度增量 ≤ 25%（并记录 token 差）。

### 6.4 仓库门禁

- `pnpm run verify`（lint + format + typecheck + test:win:coverage）；
- `pnpm run build`（bundle 外部化契约、类型产物）；
- `pnpm run test:win`（Windows 套件）；
- `pnpm run audit`（依赖门禁，按需）。
- 注意 AGENTS.md 记录的 8.3 短名 `%TEMP%` 环境限制：45 个 `test/apply-patch/*` 用例可能失败，属于既有环境限制，不计入本次回归。

## 7. 回滚方案

1. **配置级 kill switch**：`msysAdapter: false`（row config，默认 true）→ 跳过全部 adapter hooks，回到当前行为（仍保留新参数兼容与 `msys_bash` 描述更新）；可即时生效（live getter）。
2. **宿主原生 pwsh 暴露回滚**：由负责解除遮蔽的另一个插件回滚其在 `dsh-compact-batching` 的 preset 变更；本仓库不实现、不依赖该工具。
3. **prompt 回滚**：`vendor/compact-batching/prompts/msys-bash-tool.md` 为独立文件，可单独 revert；不影响运行时逻辑（`batching-guidance.md` 由另一个插件维护，不在本次改动范围）。
4. **payload 回滚**：MSYS2 树按归档 sha256 content-addressed，旧树保留；shim 目录按版本命名；回退只需改回 manifest/归档，不覆盖运行中树。
5. **版本回滚**：作为 0.14.0（minor，schema 只增可选字段/参数）发布；回退安装 0.13.1 即可恢复；旧会话记录无需迁移。
6. **数据清理**：`D:\d\dsh-pulgn` 影子目录由用户确认内容后手工删除（插件不自动删工作区外目录）；`~/.dsh/dsh-compact-batching` 下旧 payload/shim 可按既有回收逻辑清理。
7. **分阶段回滚**：M1–M6 每个里程碑独立 commit；任一阶段可单独 revert；adapter 模块与 vendored hook 点分离，回退 hook 点即恢复旧执行路径。

## 8. 风险与缓解

| 风险 | 影响 | 缓解 |
| :--- | :--- | :--- |
| 路径改写误判（URL/正则/flag/内联代码） | 命令行为改变 | 只对 Windows 原生工具改写；白名单路径形态；URL/单字母/无盘符不改写；dry-run replay + 安全集测试；fail-open |
| sandbox 路径映射交互 | 受限模式访问错误树 | 转换在 `sandbox.confine` 之前；三模式真实测试；保留 `MSYS_NO_PATHCONV` |
| pipe 采集与 host spill/job 语义偏差 | 输出截断/预览异常 | 对齐 host `OutputCollector` 的 tail/spill/offset/lossy 语义；单元+集成对照测试；M0 spike 失败则降级 |
| `PYTHONIOENCODING` 等环境变量副作用 | 工具行为变化 | 不用 `PYTHONUTF8`；仅设 stdio/消息编码；配置可覆盖；回归测试 |
| `LC_MESSAGES=C` 改变中文提示 | 用户可见语言变化 | 仅影响子进程消息；错误更可解析；可配置关闭 |
| 提示词与实际工具不一致 | 模型调用不可用的工具 | 提示词只描述 bash 工具本身，不写 PowerShell/路径/编码规则；`powershell` 由适配器改写为 `pwsh`，解析不到 `pwsh` 时保留原命令并提示 |
| PATH 过滤影响用户工具 | 某些命令找不到 | 仅子进程 env；保留用户 PATH 主项；`msysPathDeny` 可配置；文档列出过滤项 |
| payload 扩展发布复杂 | 真实二进制上线慢 | 先 shim 后二进制；shim 保留为 fallback；manifest/归档独立版本 |
| 适配器性能开销 | 每次调用变慢 | 解析 O(n)、分类缓存、路径映射缓存；p95 < 5 ms 验收 |
| 旧 schema/旧会话兼容 | 历史回放失败 | 接受 timeout 别名；输出字段只增可选；旧 sessions 只读 replay 不要求可重放 |

## 9. 待验证项（M0 spike 清单）

- [ ] `dsh-subprocess-local` 的 `'pipe'` 模式在 Windows + `sandbox.confine` + job registry 下可用，且 raw 字节完整。
- [ ] 宿主原生 `tool-pwsh` 在 compact-batching 会话中可见、可调用、sandbox/escalation 正常（遮蔽解除由另一个插件负责，不属本次改动）。
- [ ] `shell-hook` 对宿主原生 `pwsh` 工具输出（Get-Content 等）的行为符合预期。
- [ ] `LC_MESSAGES=C` + `PGCLIENTENCODING=UTF8` 对真实 psql 连接/数据的影响。
- [ ] `MAVEN_OPTS` UTF-8 参数对 mvn 输出与构建的影响（JDK 8/11/17/21/25）。
- [ ] `bsdtar` 对 `unzip` 常用 flag 的覆盖度；`git diff --no-index` 对 `diff` 常用 flag 的覆盖度。
- [ ] `unzip`/`diff`/`cmp`/`make`/`xxd` 真实二进制加入 MSYS2 归档的来源、许可与 manifest 更新流程。
- [ ] 用户确认 `D:\d\dsh-pulgn` 影子目录内容后可清理。

## 10. 验收标准（Definition of Done）

1. 第 6.3 节所有目标指标达成，并附修复前后 replay 报告。
2. `pnpm run verify`、`pnpm run build`、`pnpm run test:win` 全绿；新增模块覆盖率 ≥ 90% 行覆盖。
3. 新增/更新的测试覆盖：参数、路径、编码、采集、环境、shim、pwsh 路由文案、kill switch。
4. 工具描述与 guidance 更新并通过文本断言测试；token 增量有记录。
5. ADR-0038、spec、README、CHANGELOG 更新；回滚步骤演练通过（`msysAdapter:false` 可恢复旧行为）。
6. 无全局系统环境修改；无未披露的残余风险。

## 11. 证据与数据文件

- 全量统计：`dsh-hashline-edit/.tmp/bash-failure-analysis.json`（28,856 调用/1,578 失败等）。
- 深度分类：`dsh-hashline-edit/.tmp/bash-failure-deep.json`（缺失命令、timeout 参数、编码、powershell 分类等）。
- 宿主源码摘录：`dsh-hashline-edit/.tmp/host/`（subprocess/pwsh/bash 实现与 preset 配置）。
- 本设计基于 2026-12-26 实测环境；实施前 M0 需复核宿主版本与 payload 版本。
- 实施 dry-run 结果：`dsh-hashline-edit/.tmp/replay-dryrun.json`（200 条失败样本）。

## 12. 实施结果与验证（2026-12-28）

### 12.1 已交付

- `dsh/msys/`：`path-map.ts`、`command-parser.ts`、`windows-tools.ts`、`env.ts`、`encoding.ts`、`collector.ts`、`shims.ts`、`adapter.ts`、`index.ts`。
- 接线：`dsh/compact-tools.ts` 创建适配器并挂到 `liveConfig.msysAdapter`（live getter，与 `bashProxyEnv` 同模式）；`dsh/index.ts` 新增 volatile row-config 键 `msysAdapter`（默认 `true`）；`vendor/compact-batching/lib/msys-bash.js` 增加 hook 调用点、`timeoutMs` 参数/别名、pipe 采集、hints 渲染与可选 schema 字段。
- 描述：`vendor/compact-batching/prompts/msys-bash-tool.md` 精简为 bash 形态的短描述（约 650 字节，≤ 原 2925 字节的 1/3）；Windows 处理规则（路径转换、编码、`powershell` → `pwsh`、shim）全部由适配器内部承担，agent 无感。
- 测试：`test/msys/` 下 `path-map`、`command-parser`、`windows-tools`、`encoding`、`collector`、`env`、`shims`、`adapter`、`msys-bash-adapter`、`real-msys`（`MSYS_REAL_TEST=1` 门控）。
- 文档：`docs/adr/0038-msys-bash-command-adapter.md`、`CHANGELOG.md`、`README.md`、`dsh/README.md`、`GLOSSARY.md`、`docs/spec/README.md`。
- **未改动**：`~/.dsh` 下任何配置、`dsh-compact-batching` 仓库、`dsh/output-denoise.ts`、`preset-tools.js`、`manifest.json`/MSYS2 归档、`dsh/shell-hook.ts`；**未实现** pwsh 工具。

### 12.2 实际行为与设计偏差

- **hints 位置**：提示由 `dsh/msys/adapter.ts` 的 `renderHints` 生成（编码行、PowerShell-in-bash、内联脚本 POSIX 路径），没有单独的 `guidance.ts`。
- **参数归一化**：`adapter.resolveTimeoutMs` 处理 `timeoutMs`/`timeout`/`timeout_ms`（clamp 到 `[1000, 600000]`）；`timeouteMs` 仍拒绝，错误信息列出全部 accepted keys（含 `timeoutMs` 与两个别名）。别名在 adapter 关闭时也由 vendored 代码兜底接受。
- **workdir**：无效目录在 spawn 前以 `INVALID_ARGS` 抛出（与旧 `toWindowsPath` 的 tool 级失败语义一致），不是 `failure()` 结果对象；`/tmp`、`/home`、`/usr`、`/etc`、`/var`、`/` 映射到 prepared prefix，`/cygdrive/x/...` 与 `/x/...` 映射到存在的盘符，`~/...` 映射真实 profile。
- **解析器范围**：bash-lite 子集；解析失败 fail-open（原命令逐字节不变）；递归处理 `bash -c` 与 `$(...)`/反引号/进程替换；剥离 `env`/`command`/`exec`/`time`/`nohup`/`nice`/`stdbuf`/`timeout` 包装器；识别 `cmd` 的 `/c` 等 Windows 风格开关。
- **分类**：静态表 + PATH 解析；prepared prefix 内为 MSYS，prefix 外 `.exe`/`.cmd`/`.bat`/`.com`/`.ps1` 为 Windows 原生，未解析为 unknown（不改写）；未知 Windows 原生工具默认只转换形如 POSIX 绝对路径的 positional。
- **编码**：`ByteCollector.encoding` 是最近一次 `readFrom` 的解码结果（不是 `push` 时）；`msys-bash.js` 在读取后才取 encoding；`encoding` 仅在非 `utf-8` 时写入结果并渲染 `[output decoded from ...]`。`spill` 懒创建，超过 `spill.maxBytes` 丢弃并 unlink。
- **shims**：`SHIM_SET_VERSION = 1`，目录 `<dshHome>/dsh-compact-batching/msys-shims/v1`；生成 `python3`、`python3.cmd`、`unzip`、`diff`、`cmp`、`cmp-shim.mjs`、`xxd`、`make`；版本文件 + 原子 rename 保证幂等；任何生成脚本内容变更必须递增版本号。payload 归档未扩展。
- **timeoutMs**：仅覆盖前台 await/promote 阈值；`run_in_background: true` 忽略；默认仍为 `promoteAfterMs`。
- **kill switch**：`msysAdapter: false` 即时回到 legacy 路径处理与 host collect 模式（集成测试覆盖）；prompt 更新仍保留。
- **PowerShell 改写（2026-12-29 追加）**：`collectSimpleCommand` 在子进程 PATH 能解析 `pwsh` 时把 `powershell`/`powershell.exe` 工具词改写为 `pwsh`；`CommandPlan` 增加 `powershellRewritten`/`powershellKept`，`renderHints` 据此输出改写/保留/仅 pwsh 三种提示。`resolveOnPath` 改用 `lstatSync` 识别 Store app execution alias。

### 12.3 验证结果（可复现命令与输出）

| 检查 | 命令 | 结果 |
| :--- | :--- | :--- |
| lint | `pnpm run lint` | `oxlint` 0 warnings / 0 errors；`knip --max-issues 0` 通过 |
| format | `pnpm run format` | 全部匹配文件格式正确 |
| typecheck | `pnpm run typecheck` | `tsc --noEmit` 与 `tsc --noEmit -p tsconfig.dsh.json` 通过 |
| build | `pnpm run build` | 成功：`lib/index.js` 764,344 bytes、`lib/client.js` 16,804 bytes、`lib/types/` |
| msys 单元/集成 | `pnpm exec vitest run test/msys` | 10 个 msys 文件 105 通过、`real-msys` 默认 skipped（1）；`dsh/msys-bash-guidance.test.ts` 已删除（文本 pin 测试） |
| 关联回归 | `pnpm exec vitest run test/arch/anchor-width-single-owner.test.ts test/integration/output-format-native.test.ts test/msys` | 11 文件 / 139 tests passed |
| 完整 Windows 套件 | `pnpm run test:win` | 234 files passed / 10 failed / 3 skipped；2583 tests passed / 45 failed / 26 skipped。45 个失败全部是 AGENTS.md 记录的 8.3 短名 `%TEMP%` 环境限制（`test/apply-patch/*` 的 `path escapes the workspace through a symlink or junction`），无其他失败 |
| 真实 MSYS2 payload 探针 | `MSYS_REAL_TEST=1 MSYS_REAL_BASH=<payload>/usr/bin/bash.exe pnpm exec vitest run test/msys/real-msys.test.ts` | 1 passed：`node <posix script> <posix data>` 读取文件成功；`python` 输出 GBK 字节解码为 `中文`（`encoding: gbk`）；`PYTHONIOENCODING` 使 python stdout 为 `utf-8`；`python3 --version` 返回 Python 3.x（shim 覆盖 WindowsApps stub）；`diff`/`cmp` 退出码 1；`xxd -p` 输出 `73616d650a`；`unzip -l` 列出 zip 成员；`/tmp` workdir 解析到 payload `tmp` 且 `pwd -W` 一致。dshHome 使用临时目录，payload 只读，未写入 `~/.dsh` 配置 |
| 历史失败样本 dry-run | 对 `.tmp/bash-failure-analysis.json` 的 200 条失败样本运行 `adapter.planCommand`，结果存 `.tmp/replay-dryrun.json` | 200 条中 2 条发生路径转换（均为 `node /c/Users/.../flow-attr-*.mjs` → `node 'C:/Users/...'`，正是路径误解析失败类），无误改写；14 条命中内联代码标记，1 条命中 PowerShell 标记（仅提示，不改写） |
| shims 真实行为（子任务实测） | `test/msys/shims.test.ts` + 真实 MSYS 探测 | python3 → Python 3.12.10；diff 0/1/2 与 `-q/--brief/-u/-w/-B/-r/-N/-a`；cmp 相同/不同/`-s/-l/-n`/EOF/错误；xxd 默认/`-p/-l/-s`；unzip `-l/-p/-o -q -d`（自动建目录、含空格路径）；make 转发 `mingw32-make` 或 exit 127 |

第一次全量 `test:win` 曾出现 47 个失败：除 45 个 8.3 环境限制外，2 个由本次引入——`test/arch/anchor-width-single-owner.test.ts` 将 `command-parser.ts` 的十六进制校验正则误判为锚点宽度字面量（已改为非正则 `isHexDigits`），`test/integration/output-format-native.test.ts` 对 `resolveSwitches({})` 做精确对象断言（已补 `msysAdapter: true`）。修复后复跑为 45 个失败（全部为既有环境限制）。

### 12.4 未验证项与后续

- **修复后指标采集**：全量历史语料在真实宿主加载新版本后的失败率、U+FFFD 占比、缺失命令数、timeout 参数错误、bash 内 powershell 计数尚未重新采集；本次只完成 200 条失败样本 dry-run 与真实 payload 探针。`scripts/replay-msys-adapter.mjs` 未新增。
- **受限 sandbox 模式**：read-only/workspace-write 下 `pipe` 采集 + `sandbox.confine` 的真实运行未在本次会话内验证（fake subprocess 覆盖 pipe 采集与 job reader；转换在 `sandbox.confine` 之前的顺序已在代码中保留）。
- **真实 psql/mvn/javac**：未在本机连接环境验证 `LC_MESSAGES=C`、`PGCLIENTENCODING=UTF8`、`MAVEN_OPTS` 的端到端效果（环境变量与解码链已由单元测试和真实 python 探针覆盖）。
- **pwsh**：宿主原生 `tool-pwsh` 的遮蔽解除由另一个插件负责，不在本次验证范围；`msys_bash` 内的 `powershell`/`powershell.exe` 已由适配器改写为 `pwsh`（PowerShell 7），无 `pwsh` 时 fail-open 保留原命令并提示。
- **payload 扩展**：真实 `unzip`/`diff`/`cmp`/`xxd`/`make` 二进制加入归档留作后续独立发布；当前 shim 作为 fallback 保留。
- **8.3 短名环境限制**：45 个 `test/apply-patch/*` 失败为既有环境问题，不计入本次回归。

### 12.5 回滚

- `msysAdapter: false`（volatile row config，live getter）即时恢复 legacy 路径处理与 host collect；集成测试 `restores legacy collect mode when the adapter kill switch is off` 覆盖。
- prompt 是独立文件，可单独 revert；`dsh/msys/` 与 vendored hook 点可分别回退；shim 目录按版本命名，后续脚本变更递增 `SHIM_SET_VERSION` 即可重建。

