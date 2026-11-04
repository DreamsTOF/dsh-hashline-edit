# Handoff — dsh-hashline-edit 升级（2026-11-04）

## 一句话状态

`D:\dsh-pulgn\dsh-hashline-edit` 的 `dsh` 分支已完成本轮升级，**代码终态 `83de4b1`**（= 集成终态 `de844b1` + 一条 ADR 补写提交）；本交接文档自成一条 `docs:` 提交接在其后。集成分支全绿（269 files / 2954 tests passed / 30 skipped），`lib/index.js` 已构建（535,691 B）。剩余工作是**活体验证（用户决定自己安装）**、**GUI 客户端卡片（独立工作面）**，以及若干可选的后续小项。

## 工作区与关键路径

| 项 | 值 |
| --- | --- |
| 主检出 | `D:\dsh-pulgn\dsh-hashline-edit`，分支 `dsh` @ `83de4b1` + 本交接文档提交 |
| 构建产物 | `lib/index.js`（535,691 B，gitignored） |
| 本轮施工 worktree | `D:\dsh-wt\*` — 本次会话已清理（分支仍保留，见下） |
| DSH 源码参考 | `D:\dsh-pulgn\deepseek-harness`（**0.1.6-alpha.2**；机装 0.2.1-rc.2 的行为以 `resources/app.asar` 为准） |
| 旧状态库备份 | `~/.local/state/pi-better-edit/hash-store.20261103-191157.bak.sqlite`（80.7 MB，用户自行决定删除/重建） |

保留的分支：`feat/upgrade-integration`（= `de844b1`，集成终态）、`feat/w1-observed-observe`（`3c58ae6`）、`refactor/w2-utf8-only`（`58906a4`）、`fix/w4-serve-hygiene`（`abfeb60`）、`feat/w3-read-expansion`（`81e4902`）、`experiment/w5-gates`（`a72ec94`）。**远端：`origin/dsh` 已推送到本交接提交（含全部升级）；`v0.1.1` 标签仍指向 0.1.1 发布提交 `c6d8f54`；`main` 保持上游 `673964c` 未动。**

## 已交付（摘要，细节看下列工件）

按车道（全部已合入 `dsh`）：

- **fs/observed 接回 + 全局可观测 + 多文件 edit + 呈现描述符 + guidance 热生效 + 宿主层补口** — `feat/w1-observed-observe`
- **只留 UTF-8**（删除编码治理，−2,317 行）— `refactor/w2-utf8-only`
- **拒绝文案去重 + grep 视图授租** — `fix/w4-serve-hygiene`
- **读展开触发线 24→61 + Java/Vue 语法 + 真实语料测试** — `feat/w3-read-expansion`
- **SQL 语法闸门：判定不加** — `experiment/w5-gates`

权威工件（不要在本文件重复其内容）：

- `CHANGELOG.md` 的 `[Unreleased]` 段：本轮全部用户可见变化（Features / Bug Fixes / Documentation）
- `docs/adr/0014-utf8-only-remove-multi-encoding-governance.md`
- `docs/adr/0015-read-expansion-trigger-61-lines.md`
- `docs/adr/0016-grep-view-served-anchored-rows.md`
- `docs/adr/0017-multi-file-edit-item-level-file.md`
- `docs/adr/0018-host-fs-observed-publication.md`

- `docs/adr/0019-presentation-descriptors-host-local.md`（呈现层为何 host-local、GUI 卡片为何需要 client 入口）
- `docs/adr/0013-optional-jsonl-tool-call-metrics.md` 的 `## Amendment 2026-11-04`（全局 `tools/execute` 观察者、`attempt` 重试链、基线）
- `docs/spec/sql-vue-feasibility-gate.md`（SQL 不加的证据：真实 migration 上 17/46 解析失败、`.tql` 是 Java 模板不是 SQL）
- `README.md`、`dsh/README.md`、`GLOSSARY.md`（已与代码同步）
- `dsh/metrics/pre-w1-observed-baseline.json`（可观测基线）

## 验证状态

已由队长在集成分支上亲手复跑：

- 全量 Windows 套件：**269 files passed / 4 skipped；2954 tests passed / 30 skipped；exit 0**
- `tsc --noEmit`（两个程序）、`oxlint`、`oxfmt --check`、`knip --max-issues 0`、`build` 全部 exit 0
- 合并中修掉一处真实集成缺陷：grep 视图授租却不发 `fs/observed`（已补）

**未验证 / 环境阻塞（不要当成已通过）**：

1. **活体宿主**（用户选择自己安装）——见下节命令与四项检查。
2. **GUI 文件卡 / diff 卡**——宿主 README（`packages/core/tools/README.md:89`）明确 Web Client 不消费 `presentCall/presentResult`，走 `tool.call.toolview` + 客户端自有模型（且客户端模型钉死在内置工具的参名与信封上）。本仓当前没有 client 插件入口，属独立工作面。
3. `scripts/verify-dist.mjs`、`verify-dist-mutations.mjs`、`runtime-edge-test.mjs`、`measure-import.mjs` 需要 `pi` 运行时，本机没有 → **环境阻塞，非本次引入**。
4. pi TUI 对新呈现描述符的渲染、多文件 preview 在 TUI 的呈现、进程级崩溃注入下的 next-run repair 分支——均未实测。

## 下一会话优先事项

### 1. 活体验证（用户安装，随后可让新会话跑检查）

安装命令（由用户决定执行）：

```powershell
# 隔离试
dsh plugin --profile scratch-hashline add D:\dsh-pulgn\dsh-hashline-edit
# 或替换桌面 profile 的版本
dsh plugin --profile desktop add D:\dsh-pulgn\dsh-hashline-edit
```

建议四项检查：

1. 先 `read` 一个已存在文件，再用**内置 `write`** 覆盖它——修复前必失败（`file has not been read`），修复后应成功。
2. 用 GBK 或 UTF-16LE 编码的文件 `read`——应被拒，文案含文件路径与「请询问用户如何处理」。
3. 用内置 `grep` 搜到若干行后，直接 `edit` 命中的行——应无需重读。
4. 改 `~/.dsh/plugins/dsh-hashline-edit/guidance/<preset>/*.md` 后，**下一步**模型看到的文本应变化（不是下次会话）。

### 2. GUI 卡片（独立工作面）

需要：client 插件入口 + 按 wire tool 名注册 `tool.call.toolview`。参考宿主 README `packages/core/tools/README.md:89` 与 `dsh-client-ui-tool` 的 card 模型（`TOOL_VARIANTS`、`validReadCall`、`readCardModel`、`intendedDiff`）。可选路径：把 hashline 的 read/edit 输出适配成客户端认识的形状，或注册自定义 toolview。

### 3. 遗留小项（本轮未做）

- `edit` 的 EOF/追加插入（`at: "end"`，不变量＝文件行数自上次服务以来未变）
- shell 视图白名单扩展（`rg -n`、`Get-Content -TotalCount/-Tail`）
- 仅对 `verbatim` 模式声明 `isConcurrencySafe`
- 遗留清理：`blocked hashes`、v6 `served` 镜像表（**先复现状证明可删再删**）
- 状态库 7 天租约与体积观察（59 MB / 46k leases 是单日用量，janitor 默认 24h 一趟）

### 4. 不要重试的事

- **SQL 语法**：已判定不加，证据在 `docs/spec/sql-vue-feasibility-gate.md`。
- 不要用 `.tql` 当 SQL（它是 Java 代码生成模板）。

## 环境坑与操作要点（下次省时间）

- `pnpm install` 会因 `protobufjs`/`esbuild` 的 postinstall 报错退出，但 `node_modules` 实际可用（本次四棵 worktree 均如此）；用 `--config.enable-pre-post-scripts=false` 也一样。
- 跑 vitest 时**必须让 `node` 在 PATH**：`C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin`；否则 `test/arch/extension-entry-resolves.test.ts` 会以 `spawnSync node ENOENT` 假失败。
- `vitest.config.windows.ts` 排除了一批文件（若干 arch 测试、`bash-*` 测试等），单文件命令会静默跳过——看输出里的 exclude 列表，不要以为“跑过了”。
- `pnpm run verify` = lint + format + typecheck + `test:win:coverage`；仓库自带的 dist 脚本不在其中。
- AgentTeams 完成护栏（本会话踩过）：`acceptanceResults` 必须逐条对应契约条目、**`commandsRun` 必须逐条对应 verify 命令**、`changedPaths` 必须用**精确路径**（glob 不展开）。
- 本插件的 `write` 守卫缺陷已修，但**旧会话进程仍加载旧代码**——验证必须新会话/新装。

## 建议 skills（新会话按需调用）

- `plugin-test` — 写/审 DSH 插件测试、判断最小充分测试层级、版本迁移验证
- `plugin-runtime-debug` — 如果活体验证里出现“只在浏览器运行时坏”的现象
- `code-review` — 对 `de844b1` 做一次独立审查（本轮改动量大：+约 3,800/−2,400 行）
- `handoff` — 再次交接时

## 安全与隐私

本文件不包含任何 API key、令牌、密码或个人信息。若需要宿主配置细节，直接看本机 `~/.dsh` 配置，不要复制凭据。
