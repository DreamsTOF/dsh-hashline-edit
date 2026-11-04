# apply_patch v4 — A13 最终独立复验报告

- 被验对象：`C:\Users\dream\dsh-wt\ap4-integration`，分支 `feat/ap4-integration`，最终 HEAD `5ea486ea38b280db1e89ee053b66aa5508f9736c`（A12 二次集成）
- 验收人：verifier（独立复验，不修改产品代码）
- 日期：2026-11-04（Asia/Shanghai）
- 结论：**PASS**。A10 修复的 F1/F2、A11 修复的 F3 全部关闭；spec §9/§10 全清单与 A5 矩阵通过；`pnpm run verify` 与 `pnpm run build` 均 exit 0；A12b Web 复验证据复核通过。未发现新缺陷。

## 1. 最终执行结果

命令（产品代码未改；直接使用 packageManager 指定的 pnpm v12.0.0）：

```powershell
cd C:\Users\dream\dsh-wt\ap4-integration
pnpm run verify
pnpm run build
```

| 命令 | exit | 关键输出 |
| --- | --- | --- |
| `pnpm run verify` | **0** | lint：oxlint 0 warnings/0 errors + knip 0 issues；format：All matched files use correct format；typecheck：双 tsc 程序通过；test:win:coverage：**Test Files 202 passed \| 4 skipped (206)**，**Tests 2021 passed \| 28 skipped (2049)**；coverage：**Statements 87.92% (>=85) \| Branches 80.21% (>=80) \| Functions 93.39% (>=85) \| Lines 90.30% (>=85)** |
| `pnpm run build` | **0** | `build-dsh: wrote lib\index.js (497434 bytes) and lib\types/`；`lib/index.js` 497,434 bytes；115 个 `.d.ts`（含 `lib/types/dsh/index.d.ts`）；lib/ 116 files / 838,109 bytes |

（本机 `corepack pnpm` 在脚本内部嵌套 pnpm 时会落到 v11.22.0 并触发 packageManager 12.0.0 校验失败，所以按 packageManager 直接调用 `pnpm` v12.0.0；这是环境脚本问题，不是仓库缺陷。A12 的报告使用同样方式。）

## 2. F1/F2/F3 修复关闭复核

| Finding | 结论 | 独立证据 |
| --- | --- | --- |
| **F1** fragment 正文 context 行丢失 | **CLOSED** | `test/apply-patch/adversarial-a8.test.ts > preserves context lines in a fragment hunk body` PASS；A8 原 `it.fails` 已全部转为普通 `it`（文件中 `it.fails` 计数 = 0，9/9 passed）；最小复现 patch（alpha/beta/gamma + `@@` 正文 ` beta`/`-gamma`/`+GAMMA`）在 A12b 真实 Web 会话中 oldText=`beta\ngamma` → newText=`beta\nGAMMA`，文件为 alpha/beta/GAMMA。A10 另加 plan.test 3 个回归：context+add 保序、context-only no-op、`@@ context` 地址+正文 context。 |
| **F2** 拒绝回吐锚点不可立即重试 | **CLOSED** | `adversarial-a8.test.ts > rejects after an external change to the target line and serves rows that a retry can use` PASS；`... > retries a rejected ambiguous patch using the served candidate anchor without a read` PASS；两用例均未重新 read，直接用拒绝响应锚点 identity 重试成功。A12b 真实 Web：E_UNIQUE_MATCH 拒绝回吐 `CQUt│dup`/`CRVu│dup` → 未 read → `@@CRVu` 重试成功，undo 恢复。 |
| **F3** verify exit 非 0 / 覆盖率不达标 | **CLOSED** | `pnpm run verify` exit 0；coverage 四项 87.92 / 80.21 / 93.39 / 90.30 全部 >= 阈值；两个 A0 环境测试已由 A11 修 fixture（win32 使用 junction/确定性 path）而非 skip，全量 test:win:coverage 202 passed files / 2021 passed tests / 28 skipped / 0 failed。 |

## 3. spec §10 逐项复验

| # | §10 清单项 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | Codex 构造：Add / Update / Delete / Move / 多 hunk / `@@` / `@@ context` / `*** End of File` | **PASS** | A1 grammar 52/52；A5 grammar-acceptance 9/9；adversarial context-line test PASS（F1 修复） |
| 2 | `@@<a>`/`@@<a>-<b>`：替换、纯删除、多 hunk、跨文件 Copy/Cut | **PASS** | A5 identity 8/8；apply_patch 全部 156/156 |
| 3 | `@@` 空格规则同 patch 并存 | **PASS** | A5 identity「keeps @@ context and @@<a> identity hunks in one patch」 |
| 4 | 唯一命中：两处候选拒绝+候选行；一处命中应用 | **PASS** | A5 matching 5/5；adversarial 歧义拒绝+锚点重试 PASS（F2 修复） |
| 5 | served 校验：未服务/失效/跨文件拒绝并 serve | **PASS** | A5 served 3/3；adversarial 外部改目标行/歧义拒绝回吐后立即可重试 PASS（F2 修复） |
| 6 | 事务：失败零变化、undo 全成员、移动无半状态 | **PASS** | A5 transaction 4/4（递归逐字节快照）；A3 lifecycle-transaction 6/6；adversarial mixed batch+Cut undo PASS |
| 7 | 回吐：成功含新锚点，二次调用无需 read | **PASS** | A5 serve-chain 1/1；adversarial new-file continue PASS |
| 8 | 版本控制：engines.dsh/peer 区间 | **PASS** | package.json 0.2.0；engines.dsh `>=0.2.2-alpha.3 <0.2.3-0`；dsh devDeps 0.2.2-alpha.3；cordis 4.0.6-alpha.2；release-contract 5/5 |
| 9 | 删除完成：edit 不注册、无 prompt/悬挂测试 | **PASS（带已批准例外）** | A4 apply-patch-surface 15/15：read/apply_patch/undo_last_edit + write，edit/str_replace_editor 隐藏；`dsh/tools/edit.ts` 与 3 个 edit prompt 不存在；`src` 无 `buildEditTool/EDIT_TOOL_NAME`。注：`test/support/dsh-edit-tool.ts` 仅为 test-only seam，未注册进生产；A9 修复后 src/edit-tool.ts 与 src/payload-contract.ts 已删除，release-contract 新增 src 旧 payload/wire 扫描；round3 迁移 src/mutation-engine/engine.ts、index.ts、src/store.ts 至 test/support 并移除对应 coverage exclude。 |
| 10 | 文档：README/GLOSSARY/prompt 与文档一致 | **PASS** | A5 release-contract 5/5；README/GLOSSARY 含 apply_patch；`prompts/apply-patch.md` 与 `docs/apply-patch-v4-acceptance-matrix.md` 存在 |

A5 矩阵单独执行：**8 files passed / 40 tests passed**（命令见 A8 报告同名脚本，当前最终 HEAD）。全部 apply_patch 专项（A1+A2+A3+A4+A5+A10）：**15 files / 156 tests passed**，exit 0。

## 4. A12b Web 端复验报告复核

独立检查 `C:\\Users\\dream\\dsh-wt\\ap4-web-evidence-a12b`（不只读取报告）：

- HEAD/构建：A12b 报告 HEAD 5ea486e；实测 `lib/index.js` 497,434 bytes，SHA256 `7C34F47CAEF87F54D9F5FA53CF098427C08D5C44197EFFED34DCE78F0DE701DE`，与报告一致。
- CLI：`cli-version.txt` = `0.2.2-alpha.3`，exitCode 0。
- 安装：`plugin-add-web.log` 含 `dsh-hashline-edit` link/Already up to date；`web-dump-config.txt` 第 1503–1505 行为 `# == dsh-hashline-edit / - id: dsh-hashline-edit / name: dsh-hashline-edit`。
- 真实会话：session `4d9da4de-37a1-45b0-b07e-ef6a10fffe57`，transcript 63 行、7 个 tool/result：read hello → fragment context 补丁（oldText `beta\ngamma` → newText `beta\nGAMMA`）→ dup 歧义 E_UNIQUE_MATCH 回吐 CQUt/CRVu → 未 read 用 @@CRVu 重试成功 → undo。工具调用统计 apply_patch=3 / read=3 / undo_last_edit=1 / total=7。
- 工具表：`web-tools-table.json` 48 项，apply_patch/read/undo_last_edit/write 存在，精确 edit/str_replace_editor 不存在。
- 最终文件（独立读取 workspace）：`hello.txt` 17 bytes SHA256 `96677089CE68593C0A0AB04A2348F2CCA014285264531DEFC2AFB84B0BF0B0C0` 内容 alpha/beta/GAMMA；`dup.txt` 19 bytes SHA256 `7F1955680A263D9BF920C083C9471C62E4A34DAB0624564173254A18AF76DEDD` 内容 start/dup/dup/end。均与 `final-files.json` 一致。
- desktop：独立计算 `baseline/final-desktop-install.sha256.tsv` 均 `7B7CD83A...0C56`（7815 entries）；desktop-profile 均 `A9D8281F...97DB`（29748 entries）；baseline/final process 快照中 1320 listener PID 13784 CreationDate `2026-11-04T15:33:24.664934+08:00` 未变。
- **A12b：PASS**。

## 5. 最终数字与差异说明

- 最终 `pnpm run verify`：Test Files **202 passed | 4 skipped (206)**；Tests **2021 passed | 28 skipped (2049)**；0 failed / 0 expected-fail。
- 覆盖率：Statements **87.92%**、Branches **80.21%**、Functions **93.39%**、Lines **90.30%**，全部达到原阈值（85/80/85/85，未下调）。
- A0 基线为 2984 tests（2 failed | 2950 passed | 32 skipped）；A8 报告已完整核对 A6 移除的 1262 tests/108 files（全为 pi 适配层/旧 edit wire 面）与新增 A1–A5 144 tests。A11 在最终整合中恢复/新增 read-expansion 16 个套件与 metrics/edit-response 分支测试，A10 增加 F1/F2 回归并转换 A8 的 4 个 `it.fails`；最终 2049 tests 全部在 test:win:coverage 实际执行，无未解释丢失或跳过（28 skipped 均为 Windows 平台门控/可选 corpus 的既有类别）。

## 6. 未检查项

- 旧 `dsh-apply-patch-edit` 目录仍位于用户主工作区（仓库外），按团队纪律由用户手动删除；本仓库无对其的引用，A13 不对该外部目录做删除操作。
- 本次复验不重复测试第三方模型路由/性能；A12b 真实 Web 会话已覆盖真实 UI 的 F1/F2/undo 路径。

## 7. 结论

A13 最终独立复验 **PASS**：F1、F2、F3 全部关闭，spec §9/§10 清单与 A5 矩阵全部通过，`pnpm run verify` / `pnpm run build` exit 0，A12b Web 复验证据独立核对一致。不需要新的修复任务。
