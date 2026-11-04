# apply_patch v4 — A8 独立验收报告

- 被验对象：`C:\Users\dream\dsh-wt\ap4-integration`，分支 `feat/ap4-integration`，HEAD `428370a12c2bd089e3b2c653271d3af850c4d5dc`（A7 集成最终 HEAD）
- 验收人：verifier（独立验收，不修改产品代码）
- 日期：2026-11-04（Asia/Shanghai）
- 结论：**FAIL**。全量回归除 A0 已记录的 2 个 Windows 环境性失败外，测试全绿；但发现 2 个产品缺陷（F1、F2）以及 `pnpm run verify` 的覆盖率门槛失败（F3）。详见第 7 节。

## 1. 执行摘要

| 命令 | exit | 结果 |
| --- | --- | --- |
| `pnpm run verify` | **1** | lint / format / typecheck 通过；test:win:coverage = 187 files (2 failed \| 181 passed \| 4 skipped)，1875 tests (2 failed \| 1841 passed \| 4 expected fail \| 28 skipped)。2 个失败为 A0 基线已复现的 Windows 环境问题（anchor-file-scope fixture、hash-store-open-stamp symlink EPERM）。覆盖率 statements 83.40% < 85、branches 73.81% < 80。 |
| `pnpm run build` | **0** | `build-dsh: wrote lib\index.js (495884 bytes) and lib\types/`；lib/ 116 files / 836,559 bytes；115 个 `.d.ts`，含 `lib/types/dsh/index.d.ts`。 |

补充：本机 `corepack pnpm run verify` 在脚本内部的嵌套 `pnpm` 上会落到 v11.22.0 并触发 packageManager 12.0.0 校验失败；按 packageManager 直接使用 `pnpm`（v12.0.0）执行同一脚本，上述结果是该脚本的真实产物。该问题属本机 corepack 环境，不是仓库缺陷。

## 2. A5 验收矩阵执行

命令：

```powershell
pnpm exec vitest run --config vitest.config.windows.ts \
  test/apply-patch/grammar-acceptance.test.ts \
  test/apply-patch/identity-acceptance.test.ts \
  test/apply-patch/matching-acceptance.test.ts \
  test/apply-patch/served-acceptance.test.ts \
  test/apply-patch/transaction-acceptance.test.ts \
  test/apply-patch/serve-chain-acceptance.test.ts \
  test/apply-patch/release-contract.test.ts \
  dsh/tools/apply-patch.test.ts
```

结果：**8 files passed / 40 tests passed**，exit 0。矩阵 `docs/apply-patch-v4-acceptance-matrix.md` 与测试文件逐条对应（§10 十项全部有对应条目）。

全部 apply_patch 专项（A1+A2+A3+A4+A5）命令：

```powershell
pnpm exec vitest run --config vitest.config.windows.ts test/apply-patch dsh/tools/apply-patch.test.ts dsh/tools/apply-patch-surface.test.ts
```

结果：**14 files passed / 144 tests passed**，exit 0。

## 3. spec §10 逐项结论

| # | 清单项 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | Codex 构造：Add / Update / Delete / Move / 多 hunk / `@@` / `@@ context` / `*** End of File` | **PASS（语法解析）**；执行语义有缺陷，见 F1 | A1 `grammar.test.ts` 52/52；A5 `grammar-acceptance.test.ts` 9/9；全部 apply_patch 专项 144/144 |
| 2 | `@@<a>`/`@@<a>-<b>`：替换、纯删除、多 hunk、跨文件 Copy/Cut | **PASS** | A5 identity 8/8；A2 resolve/plan；A3 lifecycle-transaction 6/6 |
| 3 | `@@` 空格规则，同一 patch 并存 | **PASS** | A5 identity「keeps @@ context and @@<a> identity hunks in one patch」；A1 grammar 空格规则用例 |
| 4 | 唯一命中：两处候选拒绝 + 候选行；一处命中应用 | **PASS（检测与候选回吐）**；候选锚点重试受 F2 影响 | A5 matching 5/5；plan.test「rejects two same-text matches…serves both candidate rows」 |
| 5 | served 校验：未服务/失效/跨文件拒绝并 serve | **FAIL（serve 的使用性）** | 拒绝文本/行渲染 PASS（A5 served 3/3）；但拒绝返回的锚点未真正 lease，立即重试失败，见 F2 与 adversarial 用例 |
| 6 | 事务：失败零变化、undo 全成员、移动无半状态 | **PASS** | A5 transaction 4/4（递归逐字节快照）；A3 lifecycle-transaction 6/6；adversarial 混合批 + Cut undo 均 PASS |
| 7 | 回吐：成功含新锚点，二次调用无需 read | **PASS** | A5 serve-chain 1/1；adversarial「continues editing a file created by apply_patch…」PASS |
| 8 | 版本控制：engines.dsh 与 peer 区间 | **PASS** | package.json version 0.2.0；engines.dsh `>=0.2.2-alpha.3 <0.2.3-0`；dsh devDeps 0.2.2-alpha.3；cordis 4.0.6-alpha.2；release-contract 5/5 |
| 9 | 删除完成：edit 不再注册、无 prompt/悬挂测试 | **PASS（带已批准例外）** | 工具表 A4 测试：read/apply_patch/undo_last_edit + write，edit/str_replace_editor 隐藏；`prompts/edit.md` 等 3 个 edit prompt 不存在；`dsh/tools/edit.ts` 不存在；`src`/生产 `dsh` 无 `buildEditTool|EDIT_TOOL_NAME`。注：`test/support/dsh-edit-tool.ts` 作为 test-only seam 保留，被旧 hook/undo 测试使用，不注册到生产。A9 修复后 src/edit-tool.ts 与 src/payload-contract.ts 已删除，release-contract 新增 src 旧 payload/wire 扫描；round3 迁移 src/mutation-engine/engine.ts、index.ts、src/store.ts 至 test/support 并移除对应 coverage exclude。 |
| 10 | 文档：README/GLOSSARY/prompt 与文档一致 | **PASS** | release-contract 5/5；README/GLOSSARY 含 apply_patch；`prompts/apply-patch.md` 存在；A5 矩阵文档存在 |

## 4. 对抗性验证（补充阶段）

新增 `test/apply-patch/adversarial-a8.test.ts`（9 用例；其中 4 个为已知缺陷的 `it.fails` pin，见第 7 节）。运行：

```powershell
pnpm exec vitest run --config vitest.config.windows.ts test/apply-patch/adversarial-a8.test.ts
```

结果：**5 passed + 4 expected fail (9)**，exit 0。逐项：

| 场景 | 结果 |
| --- | --- |
| 多文件混合（fragment + identity + Copy + Add + Delete + Move + 文本修改），一次 undo 全部回滚 | PASS |
| 重复行用上下文序列消歧 | **FAIL（F1）**：正文 context 行被丢弃 |
| 外部只改前文（line 1），后续行的 served 锚点仍可用 | PASS |
| 外部改目标行：先拒绝并回吐当前行；再用回吐锚点重试 | **FAIL（F2）**：回吐的当前锚点未被 serve，重试报 E_STALE_ANCHOR |
| 目标被外部删除：拒绝且工作区逐字节不变 | PASS（E_NOT_FOUND） |
| 新建文件后用成功结果的新锚点继续修改，无需 read | PASS |
| Copy/Cut 批次 + undo（含源文件删除恢复） | PASS |
| 歧义拒绝后直接用候选锚点重试，无需 read | **FAIL（F2）** |
| fragment 正文 context 行保留 | **FAIL（F1）**（最小复现，见下） |

## 5. 基线差异核对

A0 基线（`feat/ap4-foundation` @ f7965b9，`test:win`）：273 files（2 failed \| 266 passed \| 5 skipped），2984 tests（2 failed \| 2950 passed \| 32 skipped）。

A7 集成（HEAD 428370a，纯 A1–A6 合并，不含本报告的 A8 adversarial 文件）：186 files（2 failed \| 180 passed \| 4 skipped），1866 tests（2 failed \| 1836 passed \| 28 skipped）。

差异核对（按测试用例名逐条，脚本化对比）：

| 项 | 数量 | 说明 |
| --- | --- | --- |
| 基线 → A7 总数 | 2984 → 1866，净 **-1118** | 全部可解释 |
| 删除 | **1262 tests / 108 files** | 全部是 A6 计划移除的 pi 适配层/旧 edit wire 面：test/tools 51 files/745（edit.*、replace-*、bash view、read TUI/read-expansion、preview/auto-read）、test/integrations/pi-lens 8/84、test/extension 3/34、test/core 22/285（pi config/store-janitor/bash/read 相关）、test/arch 7/53、test/integration 8/44、test/lifecycle-hooks 1/5、dsh/tools/edit.test.ts 12 |
| 新增 | **+144 tests / 14 files** | A1 grammar 52；A2 resolve/plan/render 14+12+5=31；A3 lifecycle-transaction 6；A4 apply-patch-surface 15；A5 acceptance 40（grammar 9、identity 8、matching 5、served 3、transaction 4、serve-chain 1、release 5、dsh apply-patch 5） |
| 保留文件中的用例数变化 | 0 files | 所有 baseline 与 A7 都存在的文件用例数完全一致 |
| Skip | 32 → 28（-4） | 减少的 4 个来自被 A6 删除的文件：config-relocation 1、edit.foreign-cut-undo 1、permission-errors 2；剩余 28 个均为 Windows symlink/权限门控或可选 corpus grammar（Vue/Java roots 缺失），类别与基线一致 |
| 合计校验 | 2984 - 1262 + 144 = 1866 | 与 A7 实际 1836 pass + 2 fail + 28 skip 完全一致 |

本报告新增 `adversarial-a8.test.ts` 9 例（5 pass + 4 expected fail），使当前 HEAD+验收提交总数为 1875 tests；不影响上面的 A7 纯合并数。

## 6. A7b Web 端实机报告复核

独立复核 `C:\Users\dream\dsh-wt\ap4-web-evidence`：

- **CLI**：`cli-version.txt` = `0.2.2-alpha.3`（exit 0）。
- **插件安装**：`plugin-add-web.log` 含 `+ dsh-hashline-edit link:C:/Users/dream/dsh-wt/ap4-integration`；`web-dump-config.txt` 第 1503–1505 行为 `# == dsh-hashline-edit / - id: dsh-hashline-edit / name: dsh-hashline-edit`；截图 `web-plugins-hashline.png` 显示 dsh-hashline-edit 开关 ON。
- **真实会话**：`web-tool-call-counts.txt` = apply_patch 7、read 4、undo_last_edit 1、total 12；transcript 含 Update/Add/Delete/Move、`E_STALE_ANCHOR` 拒绝及重试、undo；最终 `src/main.ts` 与 `notes/new.md` 状态与报告一致。
- **工具表**：`web-tools-table.json` 数组 48 个；含 apply_patch/read/undo_last_edit/write；精确名 edit、str_replace_editor **不存在**（`web-tools-table-verification.txt` 亦同）。
- **desktop 未改动**：独立计算 `baseline/after/final-desktop-install.sha256.tsv` 的 SHA256 均为 `7B7CD83AABA49CD7026778DC891DFBD49747E3C73C51C216B3481B35E7760C56`（7815 entries）；`baseline/after/final-desktop-profile.sha256.tsv` 均为 `A9D8281F3817236C999B48382BB1FC6DE2C5BD4B32A7286B912BA1F85F8697DB`（29748 entries）。`baseline-processes.json` 与 `final-processes.json` 中 1320 listener PID 13784 的 CreationDate 均为 `2026-11-04T15:33:24.664934+08:00`（进程快照还包含验收执行时产生的临时 harness 子进程，故整文件字节不同；listener 本身未变）。
- **结论：A7b PASS**。

## 7. Findings（产品缺陷 / 验收门禁）

### F1 — [high] fragment hunk 正文 context 行被丢弃（会造成文件内容丢失）

- 最小复现：文件 `ctx.txt` = `alpha\nbeta\ngamma\n`；patch：
  ```text
  *** Begin Patch
  *** Update File: ctx.txt
  @@
   beta
  -gamma
  +GAMMA
  *** End Patch
  ```
  实际结果 `alpha\nGAMMA\n`；期望 `alpha\nbeta\nGAMMA\n`（`' '` context 行是官方 Codex 语义的一部分，必须随替换保留）。
- 证据测试：`test/apply-patch/adversarial-a8.test.ts > preserves context lines in a fragment hunk body`（当前 `it.fails` pin；同根因还使 duplicate-lines 用例失败）。
- 根因：`src/apply-patch/plan.ts:535-541` 把 fragment 的 `addedLines` 仅设为 `+` 行，并用它替换整个匹配区间（含 context 行）。正确 replacement 应按 hunk body 顺序包含 `context` 与 `add` 行，丢弃 `remove` 行。
- 建议修复方向：plan.ts 构造 `replacementLines = hunk.lines.filter(line => line.op !== "remove").map(line => line.text)`（同时保序），用其作为 `PlannedMutation.lines`；补 A5 回归（context-only no-op、context+remove+add、@@ context 地址 + body context 并存）。

### F2 — [high] 拒绝回吐的当前行锚点没有真正 served，立即重试失败

- 最小复现（歧义拒绝）：文件 `config.txt` = `retries: 3\ntimeout: 30\nretries: 3\n`；patch 用 `@@` + `-retries: 3\n+retries: 5` 得到 `E_UNIQUE_MATCH` 拒绝，响应显示 `vv3i│retries: 3` 等当前行；立即用 `@@vv3i\n+retries: 5` 重试 → `[E_STALE_ANCHOR] anchor "vv3i" was not served for config.txt in this session`。外部改目标行后的 E_STALE_ANCHOR 拒绝 → 用回吐的当前锚点重试同样失败。
- 证据测试：`adversarial-a8.test.ts > retries a rejected ambiguous patch using the served candidate anchor without a read`、`... rejects after an external change to the target line and serves rows that a retry can use`（均为 `it.fails` pin）。
- 根因：`src/apply-patch/plan.ts:657-690 buildServedBlocks` 只把 baseline 的 hash 格式化成 `HASH│content` 文本，未调用 `recordServes` / `createSessionHandle(...).recordServes` 为该 session+file 建立 lease；`src/apply-patch/tool.ts` 的 `throwRejection` 也只把 block 作为文本附着到错误 envelope。于是“回吐”是 echo，不是 serve。
- 建议修复方向：在 rejection 路径（plan 失败或 tool 的 throw 前）按现有 served-session seam 对每个 `ServedFileBlock` 的 rows 建立 served/lease（保留 current snapshot hash 与 canon），再抛错；回归测试要断言“拒绝 → 不回 read → 用回吐锚点重试成功”。

### F3 — [gate] `pnpm run verify` 覆盖率门槛不通过

- `pnpm run test:win:coverage -- --coverage.reportOnFailure` 结果：statements **83.40%**（阈值 85，失败）、branches **73.81%**（阈值 80，失败）、functions 88.51%（过）、lines 86.21%（过）。
- 次要原因：A0 已记录的两个 Windows 环境性测试失败（anchor-file-scope fixture、hash-store-open-stamp symlink EPERM）使 exit 1 不可避免；即使忽略它们，覆盖率两项仍不达标。
- 说明：A0 只跑了 `test:win`，没有建立 `verify`/coverage 的基线；当前配置是 `verify → test:win:coverage`。若覆盖率门槛是发布硬门槛，需要补测试或调整 coverage include/exclude；否则应在发布流程中明确豁免。
- 建议：captain 决定是修测试覆盖（优先）还是将 `verify` 的覆盖率阈值/环境失败策略写入发布豁免；不要静默跳过。

## 8. 未检查项

- 真实第三方模型行为/性能不属 A8；A7b 的真实 Web 会话已复核（见第 6 节）。
- `dsh-apply-patch-edit` 旧包目录在仓库外，按团队纪律由用户手动删除，本报告不跨仓库断言。

## 9. 结论

A8 验收 **不通过**：全量回归与构建本身健康（除 A0 两个环境性失败），但 F1 会造成真实内容丢失、F2 使规范要求的 reject-and-serve 重试链断裂，F3 使 `pnpm run verify` 无法以 exit 0 结束。建议 captain 创建修复任务并在修复后重跑本报告的 `adversarial-a8.test.ts`（去掉 `it.fails`）与 `pnpm run verify`。
