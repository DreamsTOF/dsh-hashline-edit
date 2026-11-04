# apply_patch v4 — repair round 2 (A9 findings)

日期：2026-11-04（Asia/Shanghai）
基线：feat/ap4-integration 5ea486e（A13 最终验收）
分支：feat/ap4-repair-round2

本文件记录独立复审 t10 的 A9-01…A9-10 修复实现、验证入口与保留例外，供 t18 复审逐条复核。

## 修复摘要

| Finding | 级别 | 修复 |
| --- | --- | --- |
| A9-01 move+edit 中途失败半状态 | blocker | `runCorrelatedTransaction` 现在用 `onPublished` 在 move rename 后、内容写前登记 member；失败时 `rollbackMember` 把目标 rename 回源并只在字节不同时恢复 raw pre bytes；`renderFailure` 在存在 recovery 时输出真实 recovery 文本。新增 `onAfterMoveRename` TEST-ONLY mid-member fault seam 与只读源文件回归。 |
| A9-02 junction/symlink 逃逸 | high | plan 对每个目标（含不存在的 Add/Move destination 和 Copy/Cut source）用 `realpath` 校验最近存在祖先落在 `realpath(cwd)` 内；`fs-lifecycle.mkdirp/renameFile` 通过 `assertPathWithinWorkspace` 再断言。新增 Windows junction Add/Move 拒绝测试。 |
| A9-03 成功回吐整文件 | high | `servedBlockFor` 用 `genDiff(...,0)` 只投影 actual changed lines，超过 `SERVED_ROWS_CAP` 追加 `paginationHint`；store lease 仍记录全部结果行。新增单行修改不多吐未变更行与大 Add cap 测试。 |
| A9-04 同点零宽插入反序 | high | `applyPlannedMutations` 同 startLine 时 replacement 先于 insert，同点 insert 按提交逆序 splice 以得到提交顺序；lifecycle 复用同一函数。新增同点/相邻插入测试。 |
| A9-05 大文件拒绝回吐前 150 行 | medium | `buildServedBlocks` 依据 problem `line`（stale anchor 的 servedLine）生成局部窗口并复用 `buildRangeServeBlock` 的 paginationHint；新增 200 行文件 stale anchor 拒绝后免 read 重试测试。 |
| A9-06 旧 edit payload/wire 残留 | medium | 删除 `src/edit-tool.ts` 与 `src/payload-contract.ts`；内部 normalized types 迁至 `src/mutation-engine/edit-request.ts`；旧 edit use-case/payload admission 仅作为 test-only 代码位于 `test/support/edit-use-case.ts`/`test/support/payload-contract.ts`；移除 vitest coverage exclude 与 knip ignore；release-contract 增加 src 旧 payload/wire 扫描。保留 `test/support/dsh-edit-tool.ts` 测试 seam 的依据是 captain 的 A6 任务明确指令（“dsh/tools/edit.ts 移至 test/support/dsh-edit-tool.ts（仅测试 seam，生产不再注册 edit）”），因此 §10-9 记为 PASS（带已批准例外），不把删除标为无条件 PASS。 |
| A9-07 read/undo prompt 旧词汇 | medium | `prompts/read.md`、`read-guidelines.md`、`undo-last-edit.md`、`undo-last-edit-guidelines.md`、`undo-last-edit-snippet.md` 统一为 apply_patch identity hunk 词汇；undo 明确覆盖整批与 add/delete/move 生命周期；新增 `test/apply-patch/prompt-consistency.test.ts`。 |
| A9-08 EOF add-only 插到文件头 | medium | `matchFragmentHunk` 在 `oldLines.length === 0 && endOfFile` 时把插入点设为 `fileLines.length`；新增执行级 EOF add-only 测试。 |
| A9-09 文档错误码不一致 | low | `docs/apply-patch-v4-internals.md` §5.2 改为统一 `E_STALE_ANCHOR` 并说明消息区分 never-served / stale / foreign；§4 路径说明补 junction/realpath。 |
| A9-10 context 行计入行数 | low | `countMutationLines` 改用 `mutationDelta` 的实际 diff 计数（扣除 context 保留行）；新增 context+remove+add 的 addedLines/removedLines 断言。 |

## 验证

- `pnpm exec vitest run --config vitest.config.windows.ts test/apply-patch dsh/tools/apply-patch.test.ts dsh/tools/apply-patch-surface.test.ts`
- `pnpm run typecheck`
- `pnpm run verify`
- `pnpm run build`

最终验证：`pnpm run verify` exit 0；Test Files **204 passed | 4 skipped (208)**；Tests **2037 passed | 28 skipped (2065)**；coverage **statements 87.94% | branches 80.25% | functions 93.48% | lines 90.32%**（阈值 85/80/85/85）。`pnpm run build` exit 0；`lib/index.js` **502,600 bytes**。

## 保留例外（A9-06）

`test/support/dsh-edit-tool.ts`（以及其依赖的 `test/support/edit-use-case.ts`、
`test/support/payload-contract.ts`）是 test-only seam：不进入 `src/`、不进入 `dsh/index.ts`、
不注册 edit 工具，仅被旧 hook/undo 回归测试用来产生历史。生产代码中不存在
`src/edit-tool.ts` / `src/payload-contract.ts`，release-contract 会扫描并阻止它们回流。

