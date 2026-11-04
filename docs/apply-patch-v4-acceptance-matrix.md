# apply_patch v4 — 验收矩阵（A5）

状态：**初始红**。本分支（`feat/ap4-tests`，base `feat/ap4-foundation` @ `f7965b9`）只交付独立验收测试与本文档，不含产品实现；初始失败按任务约定是预期状态。实现合入后本矩阵就是 §10 的回归清单。

规格：`docs/edit-plugin-merge/apply-patch-v4-spec.md`（仓库外：`C:\Users\dream\dsh-pulgn\docs\edit-plugin-merge\apply-patch-v4-spec.md`）。

## 运行命令

```powershell
corepack pnpm exec vitest run --config vitest.config.windows.ts test/apply-patch dsh/tools/apply-patch.test.ts
```

## 夹具与边界

- 每个用例使用 `mkdtemp` 下的临时工作区，不依赖真实用户文件；hash store 由 `test/support/isolate-store.ts` 按 worker 隔离。
- 行为用例只通过公开 seam `createApplyPatchTool()`（`src/apply-patch/tool.ts`）调用；身份模式的锚点通过生产 `read` 工具（`dsh/tools/read.ts`）真实 serve，不伪造 served 状态。
- 事务回滚用例通过 `commitPlan()` 的 TEST-ONLY 故障注入点（`onBetweenWrites`）制造提交中失败，然后对工作区做递归逐字节快照对比。
- 表面用例通过 `dsh/tools/apply-patch.test.ts` 驱动 dsh 工具定义与插件安装（fake Cordis agent），并钉住 `read` 的 `HASH│content` 输出契约。
- 拒绝断言：直接 use-case 用例兼容 throw `DomainError` 与渲染 `isError` 两种表面；dsh 用例强制要求 A0/A7 裁决的 throw → `DshToolError`，并断言 `servedBlock`/当前行锚点。

## spec §10 清单矩阵

| # | §10 清单项 | 覆盖测试（文件 > 用例） | 初始状态 |
| --- | --- | --- | --- |
| 1 | Codex 每个构造：Add / Update / Delete / Move / 多 hunk / `@@` / `@@ context` / `*** End of File` | `test/apply-patch/grammar-acceptance.test.ts` > applies *** Add File… / applies *** Update File with a bare @@… / applies *** Delete File / applies *** Update File + *** Move to… / applies multiple fragment hunks… / resolves @@ <context>… / pins a fragment hunk to the file tail…（另含 End of File 负例） | 失败：A0 stub（`createApplyPatchTool` 未实现） |
| 2 | `@@<a>` 与 `@@<a>-<b>`：替换、纯删除、多 hunk、跨文件 Copy、跨文件 Cut | `test/apply-patch/identity-acceptance.test.ts` > replaces one line with @@<a> / replaces a closed span… / deletes a span when… / applies multiple identity hunks… / copies a served source span… / cuts a served source span… | 失败：A0 stub |
| 3 | `@@` 空格规则：无空格 = 身份、带空格 = 上下文，同一 patch 并存 | `test/apply-patch/identity-acceptance.test.ts` > keeps @@ context and @@<a> identity hunks in one patch；语法层单测见 `test/apply-patch/grammar.test.ts`（A1） | 失败：A0 stub |
| 4 | 唯一命中：两处候选 → 拒绝 + 候选行；一处命中 → 应用 | `test/apply-patch/matching-acceptance.test.ts` > rejects two candidate matches with E_UNIQUE_MATCH… / applies a fragment hunk whose old lines match exactly one place / rejects two hits for a @@ <context> anchor line（另：byte-exact、overlap 负例） | 失败：A0 stub |
| 5 | served 校验：未服务 / 失效 / 跨文件锚点各自拒绝并 serve | `test/apply-patch/served-acceptance.test.ts` > rejects an anchor never served… / rejects a superseded anchor… / rejects an anchor served for another file… | 失败：A0 stub |
| 6 | 事务：任一失败磁盘零变化（逐字节）；undo 覆盖全部成员；移动失败无半状态 | `test/apply-patch/transaction-acceptance.test.ts` > leaves the disk byte-identical… / rolls back every member when a commit fails… / undo reverts every member… / rejects a move onto an existing destination… | 失败：A0 stub |
| 7 | 回吐：成功结果含新锚点行；紧接着用这些锚点第二次调用无需 `read` 即成功 | `test/apply-patch/serve-chain-acceptance.test.ts` > returns the changed lines' new anchors and accepts them on the next call without a read | 失败：A0 stub |
| 8 | 版本控制：`engines.dsh` 与 peer 版本区间按仓库约定更新 | `test/apply-patch/release-contract.test.ts` > declares the 0.2.2-alpha.3 host and peer ranges… | **通过**（A0 已完成） |
| 9 | 删除完成：旧包目录消失、`edit` 不再注册、无悬挂 prompt/测试 | `dsh/tools/apply-patch.test.ts` > registers apply_patch and no edit…；`test/apply-patch/release-contract.test.ts` > removes the edit registration… / ships the apply_patch guidance file and no retired edit prompt | 失败：A4/A6 未完成（当前工具表仍是 read/edit/undo；`dsh/index.ts` 仍引用 `buildEditTool`） |
| 10 | 文档：README、GLOSSARY、prompt 与本文档一致 | `test/apply-patch/release-contract.test.ts` > documents apply_patch in README and GLOSSARY / ships the apply_patch guidance file… | 失败：A6 未完成 |

补充（§9 步骤 2/3 的判据，§10 未单列）：`test/apply-patch/matching-acceptance.test.ts` 的 byte-exact 与 overlap 用例；`test/apply-patch/identity-acceptance.test.ts` 的“Copy/Cut 仅允许身份目标，片段模式 → `E_PATCH_SYNTAX` + patch 行号”用例（对应 captain 已确认的 §5.5 澄清）。

## 初始结果分类

采集时间：2026-11-04（Asia/Shanghai）。命令同上，JSON reporter 汇总：

```text
Test Files  8 failed (8)
Tests       36 failed | 2 passed | 2 skipped (40)
```

| 类别 | 数量 | 明细 |
| --- | --- | --- |
| 已可运行并通过 | 2 | §10-8 版本区间；`dsh surface — read output contract` 的 `HASH│content` 契约 |
| 暂时失败：A0 合约 stub | 30 | `createApplyPatchTool()` 抛 `not implemented (A0 contract stub)`：grammar 9、identity 8、matching 5、served 3、transaction 4、serve-chain 1 |
| 暂时失败：A4 surface 未交付 | 2 | `dsh/tools/apply-patch.ts` 不存在（presence 用例失败）；工具表仍注册 `edit`、缺 `apply_patch` |
| 暂时失败：A6 cleanup/release 未完成 | 4 | 版本仍 0.1.1、无 `prompts/apply-patch.md`、README/GLOSSARY 未更新、`dsh/index.ts` 仍引用 `buildEditTool` |
| 暂时跳过 | 2 | dsh adapter 执行与拒绝用例在 surface 模块缺失时 `skipIf`，模块落地后自动启用 |

## 测试文件清单

| 文件 | 用例数 | 覆盖 |
| --- | --- | --- |
| `test/apply-patch/grammar-acceptance.test.ts` | 9 | §10-1 Codex 构造（含 EOF 负例、Move+文本修改同批） |
| `test/apply-patch/identity-acceptance.test.ts` | 8 | §10-2/3 身份模式、Copy/Cut、空格规则、引用片段拒绝 |
| `test/apply-patch/matching-acceptance.test.ts` | 5 | §10-4 唯一命中、候选回吐、byte-exact、context 歧义、重叠 |
| `test/apply-patch/served-acceptance.test.ts` | 3 | §10-5 未服务/失效/跨文件锚点拒绝并 serve |
| `test/apply-patch/transaction-acceptance.test.ts` | 4 | §10-6 零写入、提交回滚、整批 undo、移动失败 |
| `test/apply-patch/serve-chain-acceptance.test.ts` | 1 | §10-7 新锚点二次调用 |
| `test/apply-patch/release-contract.test.ts` | 5 | §10-8/9/10 版本、删除、文档 |
| `dsh/tools/apply-patch.test.ts` | 5 | §10-9 工具表、read 契约、dsh adapter 成功/拒绝 |
| `test/apply-patch/acceptance-helpers.ts` | — | 临时工作区、真实 read-serve、快照/拒绝捕获夹具 |

合计 **40** 个测试用例（36 failed / 2 passed / 2 skipped 为初始快照）。

## 外部/人工项

- **旧包目录消失**：`C:\Users\dream\dsh-pulgn\dsh-apply-patch-edit` 在本仓库之外，按团队纪律由用户手动删除，自动化套件不做跨仓库断言；由 A6/A9 记录证据。
- **真实 Web 宿主**：真实 dsh web profile 的安装/会话冒烟属 A7b（web-tester），本套件只覆盖插件表面与引擎行为。
- 本套件不修改产品代码；实现合入后如有失败，按失败用例逐条作为验收 finding 处理，不以修改测试来适配实现。
