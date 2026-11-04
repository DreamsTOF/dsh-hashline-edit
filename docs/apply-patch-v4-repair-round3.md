# apply_patch v4 — repair round 3 (A9R2 findings)

日期：2026-11-04（Asia/Shanghai）
基线：feat/ap4-integration f694376（A9 repair-round-2 合并后）
分支：feat/ap4-repair-round3

本文件记录 t18 review-round-2 的 A9R2-01…A9R2-03 修复与验证，供 t20 复审逐项复核。

## 修复摘要

| Finding | 级别 | 修复 |
| --- | --- | --- |
| A9R2-01 candidateRows 被合成区间 + cap | high | `buildServedBlocks` 的 candidateRows 分支不再计算 first..last 区间；按 `problem.candidates` 的每一行生成 `ServedRow`（按行去重、位置排序），只有候选数超过 `SERVED_ROWS_CAP` 时才截断并附 `paginationHint` continuation。新增 500 行文件 line1/line500 双候选 regression：四个候选锚点均出现在单次拒绝响应中，两个候选分别无需 read 直接 identity 重试成功。 |
| A9R2-02 inside junction 与 commit race | medium | `isPathWithinWorkspace` 从文件系统根开始逐段 `lstat`，任何 `isSymbolicLink`/realpath 与 lexical path 不一致的组件（含 Windows junction）直接拒绝；并在 `commitMember` 的 keep/add `writeAtomic` 之前调用 `assertPathWithinWorkspace(workspaceRoot, absolutePath)`。新增 inside junction Add 拒绝与 post-plan junction race（commit 回调中创建 junction）回归。 |
| A9R2-03 剩余 engine wrapper/store 与 coverage exclude | low | 将 `src/mutation-engine/engine.ts`、`src/mutation-engine/index.ts`、`src/store.ts` 迁移到 `test/support/{engine,engine-index,store-memory}.ts`，更新所有测试 import；删除三个生产文件并从 `vitest.config.windows.ts` coverage exclude 移除。release-contract 增加三文件不在 src、test/support seam 存在的断言。 |

## 验证

`pnpm exec vitest run --config vitest.config.windows.ts test/apply-patch/repair-round3.test.ts`：3 tests passed。

最终：`pnpm run verify` exit 0；Test Files **205 passed | 4 skipped (209)**；Tests **2040 passed | 28 skipped (2068)**（新增 3 个 round3 回归）；coverage **statements 87.93% | branches 80.25% | functions 93.35% | lines 90.33%**（阈值 85/80/85/85）；`pnpm run build` exit 0，`lib/index.js` **503,755 bytes**。

## 保留 seam

`test/support/dsh-edit-tool.ts`、`test/support/edit-use-case.ts`、`test/support/payload-contract.ts`、`test/support/engine.ts`、`test/support/engine-index.ts`、`test/support/store-memory.ts` 全部是 test-only：
不进入 `src/`、不进入 `dsh/index.ts`、不注册 edit 工具；仅由旧 hook/undo/engine 回归测试使用。生产目录中对应文件已删除，release-contract 会扫描并阻止回流。

