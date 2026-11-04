# apply_patch v4 — baseline (A0)

Date: 2026-11-04
Worktree: `C:\Users\dream\dsh-wt\ap4-foundation`
Branch: `feat/ap4-foundation` (created from `dsh` @ `507c11f`)
Target host: DSH **0.2.2-alpha.3** (web profile only; the desktop installation was not touched)
Environment: Windows, Node.js `v24.18.0`, pnpm `12.0.0` via `corepack pnpm`

## 1. Dependency upgrade

`package.json` devDependencies:

| Package | Before | After |
| --- | --- | --- |
| `@deepseek-ai/dsh-agent` | `0.2.1-rc.2` | `0.2.2-alpha.3` |
| `@deepseek-ai/dsh-fs` | `0.2.1-rc.2` | `0.2.2-alpha.3` |
| `@deepseek-ai/dsh-home-paths` | `0.2.1-rc.2` | `0.2.2-alpha.3` |
| `@deepseek-ai/dsh-sandbox` | `0.2.1-rc.2` | `0.2.2-alpha.3` |
| `@deepseek-ai/dsh-tools` | `0.2.1-rc.2` | `0.2.2-alpha.3` |
| `@deepseek-ai/cordis` | `^4.0.5` | `4.0.6-alpha.2` |

`engines` gained the host declaration:

```json
"engines": {
  "node": ">=24.0.0",
  "dsh": ">=0.2.2-alpha.3 <0.2.3-0"
}
```

The cordis bump is required, not optional: every `@deepseek-ai/dsh-*` 0.2.2-alpha.3
package declares `@deepseek-ai/cordis: ~4.0.6-alpha.2` as a peer. The local
`deepseek-harness` source checkout pins the same `4.0.6-alpha.2` for its vendored
cordis package.

## 2. Install

Command (first run):

```powershell
corepack pnpm install --config.enable-pre-post-scripts=false
```

Result: exit code **0**, 551 packages installed, 1m11s. The repo's own `prepare`
hook ran anyway (pnpm runs the project's own lifecycle script; the flag only
affects dependency pre/post scripts): it reported "git hooks were not installed;
continuing" and rebuilt `dist/index.js` (gitignored).

Install exceptions recorded:

- `pnpm install` printed peer-dependency warnings before the cordis bump:
  `unmet peer @deepseek-ai/cordis` — installed `4.0.5`, wanted `~4.0.6-alpha.2`
  by the 0.2.2-alpha.3 packages.
- After upgrading cordis to `4.0.6-alpha.2` and reinstalling (5.2s), `corepack
  pnpm peers check` returns exit **0** / "No peer dependency issues found".
- One deprecated transitive subdependency: `node-domexception@1.0.0`
  (transitive; not a blocker).

## 3. Typecheck baseline (upgraded dependencies)

Command:

```powershell
corepack pnpm run typecheck
```

`tsc --noEmit && tsc --noEmit -p tsconfig.dsh.json`

Result: exit code **0**, zero diagnostics on both projects. **No dsh/
host-adapter changes were needed for 0.2.2-alpha.3**: the public surface used by
this plugin (`@deepseek-ai/dsh-tools`, `dsh-agent`, `dsh-fs`, `dsh-sandbox`,
`dsh-home-paths`) is source-compatible for this codebase.

## 4. Test baseline (Windows suite)

Command:

```powershell
corepack pnpm run test:win
```

(`vitest run --config vitest.config.windows.ts`)

Result: exit code **1**

```text
Test Files  2 failed | 266 passed | 5 skipped (273)
     Tests  2 failed | 2950 passed | 32 skipped (2984)
  Duration  189.17s
```

### Failure list

1. `test/core/anchor-file-scope.test.ts` → "C1 companion: a fixed colliding pair
   shares a spelling (ADR-0030 §1)"
   `AssertionError: expected 0 to be greater than or equal to 1` (line 78).
   The pinned collision fixture derives anchors from the Windows
   drive-letter-prefixed resolved path; on this host the fixed `crow N` pair has
   zero shared spellings. Deterministic (rerun alone: 1 failed | 9 passed).
2. `test/core/hash-store-open-stamp.test.ts` → "two sequential opens in one
   process (#87c) > runs slow then fast, then fast then slow, on one store in one
   process"
   `Error: EPERM: operation not permitted, symlink …\alias`. Creating a
   directory symlink requires Windows Developer Mode / elevation; the test
   environment does not grant it.

### Pre-existing proof

Both failures are **pre-existing and environmental, not caused by the
0.2.2-alpha.3 upgrade**. A detached worktree at the untouched baseline commit
`507c11f` with its original lockfile (0.2.1-rc.2) was installed with
`--frozen-lockfile` and the same two test files were run:

```text
Test Files  2 failed (2)
     Tests  2 failed | 24 passed (26)
```

The same two tests fail with the same assertions. The hashline hash derivation
and the symlink fixture are independent of the DSH packages; the upgraded
packages are only build/typecheck dependencies here.

No other test failure was observed.

`pnpm run test` (the default `vitest.config.ts`, which is not the Windows
target) was also attempted; it exercises POSIX/bash fixtures (path-separator
assertions, symlink creation) that are not supported by this Windows
environment and fails for platform reasons unrelated to the dependency
upgrade. The canonical baseline for this repo on Windows is `test:win`.


## 5. Post-A0 re-verification

After the shared-contract stubs (`src/apply-patch/*`) and the two docs were
added, the same checks were re-run on the final state:

| Command | Exit | Result |
| --- | --- | --- |
| `corepack pnpm run typecheck` | 0 | no diagnostics |
| `corepack pnpm run lint` | 0 | oxlint 0 warnings/0 errors; knip 0 issues |
| `corepack pnpm run format` | 0 | all files formatted |
| `corepack pnpm run test:win` | 1 | 2 failed / 266 passed / 5 skipped test files — the same two pre-existing failures only |

One transient regression was found and fixed while adding the stubs:
`test/core/error-codes.test.ts` checks every `E_*` literal against the README
table, so the two new code names (`E_PATCH_SYNTAX`, `E_UNIQUE_MATCH`) were added
to the README error-code table before the final run.

## 6. Conclusion

The 0.2.2-alpha.3 dependency set is frozen as the baseline: typecheck is green,
the Windows suite has 2950 passing tests and only the two pre-existing
environmental failures. The apply-patch v4 work starts from this commit without
any engine or adapter repair.
