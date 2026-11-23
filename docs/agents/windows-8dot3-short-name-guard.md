# Windows 8.3 Short Names vs. the Workspace Boundary Guard

A local-only environmental limitation of running this repo's test suite on Windows. It is **not** a defect in
the workspace boundary check and must not be "fixed" by loosening that check.

## Symptom

On a Windows host whose `%TEMP%` path traverses an 8.3 short name — typically
`C:\Users\ADMINI~1\AppData\Local\Temp` — the `test/apply-patch/*` acceptance suites fail with:

```text
[MODEL] [E_PATCH_SYNTAX] ... path escapes the workspace through a symlink or junction
```

A full local run shows 45 such failures across `test/apply-patch/*` and `dsh/tools/apply-patch.test.ts`;
the same suites pass on Linux and on a Windows host whose temp path has no short-name component.

## Cause

`isPathWithinWorkspace` (`src/fs-lifecycle.ts`) walks every component of the target path and rejects the path
when `realpath(component) !== component`, a conservative proof that a junction is not hiding between the
workspace root and the target. Windows 8.3 aliases defeat that specific equality:

```text
ADMINI~1                                  -> realpath C:\Users\Administrator
C:\Users\ADMINI~1\AppData\Local\Temp   -> realpath C:\Users\Administrator\AppData\Local\Temp
```

The component is **not** a symlink or a junction — `lstat` reports a plain directory — but its `realpath`
differs from its lexical spelling, so the equality test fires. The test fixtures create their workspaces with
`mkdtemp(join(tmpdir(), prefix))`, which inherits the short-name prefix from `%TEMP%`, so every fixture path
carries the alias and the guard refuses every fixture write.

The conservative outcome is the correct one for the guard: the equality test cannot distinguish an 8.3 alias
from a junction without extra Windows-specific API work, and failing closed is exactly what this check is for.
The environment is what differs, not the contract.

## Consequence and mitigation

The failure is environmental and reproducible; treat it as a known local baseline rather than a regression:

- `pnpm run test:coverage` (the gate `release.yml` runs) still exits **0** locally on this host — the coverage
  thresholds pass, and the 45 failures are counted, not silently skipped.
- CI runs on `ubuntu-latest` and is unaffected.
- To get a clean local run, set **`TEMP`** (not `TMPDIR`, not `TMP` — on Windows only `TEMP` moves
  `os.tmpdir()`) to a directory whose own path has no 8.3 component, so `mkdtemp` builds fixtures
  every one of whose components satisfies `realpath(x) === x`:

  ```bash
  TEMP='C:\msys-tmp' node node_modules/vitest/vitest.mjs run --config vitest.config.windows.ts
  ```

  Verified on this host: with `TEMP` set that way, `test/apply-patch/*` and
  `dsh/tools/apply-patch.test.ts` go from 45 failures to **16/16 files passing**. A full run then reports
  only genuine results.

  Note that `fs.realpathSync(process.env.TEMP)` is **not** a useful check here: on this host it returns the
  short name unchanged (`C:\Users\ADMINI~1\AppData\Local\Temp`), yet the guard still sees the long form.
  Judge the override by running the suite, not by inspecting `realpath` of an unaltered path.
## What not to do

Do not weaken `isPathWithinWorkspace` to special-case 8.3 aliases, and do not make the fixtures skip on
Windows: both would hide a genuine junction escape on the platform where the check matters most. If a real
short-name-tolerant implementation is ever wanted, it belongs in its own ADR with an explicit argument that
`GetFinalPathNameByHandle`-style resolution cannot be substituted cheaply — not as a test workaround.
