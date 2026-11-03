# dsh adapter

This directory is the DeepSeek Harness (dsh) host layer for the hashline core.
It is **ours**: upstream merges never touch it, and nothing here may be merged
back into `src/`.

## Boundary

| Area | Owner | Rule |
| --- | --- | --- |
| `src/**` | upstream `pi-better-edit` | Semantic source. Port behavior by merging upstream; do not fork logic here. |
| `index.ts` | upstream | pi extension entry. Excluded from the dsh build. |
| `dsh/**` | this repo | dsh wiring only: tool registration, fs bridge, sandbox, encoding governance, guidance, shell integration, write integration, metrics. |

The rule of thumb: if a change would be meaningful to a pi user, it belongs in
`src/` and should go upstream. If it only exists because dsh has different
services, it belongs here.

## Layout (M5)

| Path | Purpose |
| --- | --- |
| `contracts.ts` | Shared lane contract: `ToolContext`, `FileIO`, `FileStat`, `SandboxArgs`, `SandboxDecision`, `SandboxController`, `ToolDependencies` (`io`, `sandbox`, optional `coreIo` and `metrics`), `ToolDefinitionFactory`. |
| `fs.ts` | Local `node:fs/promises` implementation of `FileIO` with boundary validation (absolute path, null byte, access-mode bitmask), plus the two M5 `CoreReadIo` bridges: `createCoreReadIo(io)` over the local seam and `createCtxFsCoreReadIo(fs)` over a mounted `ctx.fs`. |
| `sandbox.ts` | `FsSandboxController`: the `sandbox_permissions`/`justification` escalation fields, per-call policy resolution, approval choreography and denial-marker mapping. |
| `index.ts` | Cordis plugin entry. Listens for `agent/created` and installs the three tools plus guidance/write/shell integration on the agent's own scope inside `agent.ctx.effect`; builds one `CoreReadIo` per agent. |
| `tools/` | `read` / `edit` / `undo_last_edit` registration and payload mapping. `read.ts` also owns the governed decode/serve helpers the shell view reuses and the per-agent read-expansion provider; `edit.ts` owns the forward encoding bridge; `undo.ts` resolves correlated-cut members before the core undo. |
| `encoding.ts` | Host encoding governance: deterministic read admission (hint → BOM → strict UTF-8 → autoGuess gate → Top-3), the version-gated per-target state memo, and the save-side codec (`encodeForSave`, lossy-degrade reporting). |
| `encoding-bridge.ts` | The shared UTF-8 staging bridge for `edit` and `undo_last_edit`: `captureEncodingBridges` / `finishEncodingBridges` / `restoreEncodingBridges` over a member list, preserving BOM and line ending and restoring captured bytes on refusal. |
| `guidance.ts` | Per-preset prompt sections for the three tools: resolves a preset, materializes `<DSH_HOME>/plugins/dsh-hashline-edit/guidance/<preset>/<section>.md`, applies overrides, and falls back to the stable `default` preset when no `agentPresets` service is mounted. |
| `write-hook.ts` | Built-in `write` integration: the served-echo guard plus the anchored-row echo; a post-write encoding finalize and auto-read re-serve the written file so a following `edit` has fresh anchors. |
| `shell-view.ts` | The pwsh/bash shell-view planner: parse a whitelisted read-only file command, align its stdout to disk lines, then serve the aligned lines through the read tool's seam. |
| `shell-hook.ts` | The `tools/post-execute` listener that rewrites a successfully captured foreground stdout with the shell-view rows; every failure or ambiguity passes the raw output through. |
| `host-compat.ts` | Host shim for the host-neutral utilities the core imports from pi (`formatSize`, `truncateHead`, `withFileMutationQueue`); aliased in by the dsh build only. |
| `metrics/` | JSONL tool-call telemetry (`events.ts`), the boundary instrumentation (`instrument.ts`) and the offline summarizer (`summary.ts`). |
| `baseline/` | Milestone measurement baselines M0–M5. |

## Host plugin contract

`dsh/index.ts` exports the standard Cordis plugin surface:

- `name = "dsh-hashline-edit"` — loader diagnostics.
- `inject = ["tools", "systemPrompt"]` — the registries the per-agent install
  touches. Optional services (`fs`, `sandboxPolicy`, `approval`) are read with
  `ctx.get(...)` so a composition without them still loads.
- `apply(rootCtx)` — subscribes to `agent/created`; each agent is installed at
  most once and every registration lives in that agent's own effect, so the
  built-in `read`/`edit` are shadowed for that agent only and unwind on
  disposal.

The lane module contract is fixed by `contracts.ts`:
`dsh/tools/read.ts` exports `buildReadTool`, `dsh/tools/edit.ts` exports
`buildEditTool`, and `dsh/tools/undo.ts` exports `buildUndoTool`; each is a
`ToolDefinitionFactory` returning one `defineTool` definition named `read`,
`edit`, or `undo_last_edit`. `dsh/host.test.ts` pins the registration names
against a fake agent context.

## ctx.fs bridge (M5: read-only)

The **read path** accepts the core's injected `CoreReadIo` port: `prepareFile`,
`loadFileKindAndText`, `decodeNormText`, `valAccess` and `readBytes` all take
an optional port and keep their `node:fs` default. `dsh/index.ts` builds one
port per agent: `createCtxFsCoreReadIo` when a `ctx.fs` service is mounted,
otherwise the local `createCoreReadIo` over `FileIO`.

Detection reads the sniff window and every later chunk through
`CoreReadIo.readRange`. The dsh read tool still makes one whole-file
`readFile` call for encoding governance (`decodeForOpen` takes complete bytes),
and the core then normalizes the complete text; those two whole-file reads are
bounded by `MAX_BYTES` and are the remaining `readRange` candidates (incremental
governed decoding / normalized-text streaming). The UTF-8 round-trip oracle also
uses `readFile`, but only when a replacement character makes the decode
suspicious. `dsh/io-bridge.test.ts` pins that the local port produces the same
served rows as the node:fs path, that a fake `ctx.fs` target drives a served
read through the tool, and that detection streams through `readRange`.

Backend identity is deliberately opaque: `ctx.fs` does not expose `ino`/`ctime`,
so `fileStatsOf` returns `undefined`, ADR-0043 stat adoption is skipped for that
target, and the read path falls back to content hashing. Local `node:fs` still
supplies the same four stat fields and keeps today's adoption behaviour.

Mutation seams remain local-only. `writeAtomic`, the mutation engine and undo
are not bridged (M6 needs target-keyed store state and versioned writes), and
when a `ctx.fs` bridge is mounted `edit`/`undo_last_edit` fail closed with
`E_NOT_FOUND` when the target is not reachable through the local `FileIO`
(`dsh/io-bridge.test.ts` covers both). The dsh read factory passes a
bridge-backed `readTextFile` into the read-expansion providers; the grammar
cache itself remains host-local.

## Encoding and the staging bridge

`dsh/encoding.ts` is the single codec for reads and saves. Read admission is
deterministic: explicit hint → BOM sniff → strict UTF-8 → the autoGuess gate →
Top-3 candidate preview; a successful read records `EncodingState` in a
per-process, version-gated memo (`encodingStateFor` drops a stale entry). The
save side (`encodeForSave`) inverts that state over the written text, including
BOM and line ending; a legacy code page that cannot represent the text returns
`degraded: true` and never writes lossy bytes.

`dsh/encoding-bridge.ts` is the host glue between that codec and the UTF-8-only
core mutation pipeline. Because the core reads and writes through its own
`node:fs` path, a legacy/UTF-16 file must be staged as UTF-8 before the core
runs and re-encoded after it commits:

- `captureEncodingBridges` stages every member of a mutation whose recorded
  state is legacy/UTF-16 (deduped; all-or-nothing with rollback of already
  staged members);
- `finishEncodingBridges` inverts each member's state over the core's UTF-8
  result, re-records the version, and collects lossy-degrade warnings;
- `restoreEncodingBridges` puts every captured pre-mutation byte back on a
  refusal.

`edit` uses this for its target and foreign-cut source members; `undo_last_edit`
resolves the cut transaction from the undo store (`getUndo` → `transactionId` →
`readUndoTransaction`) and bridges every member. Members without a recorded
state keep the core's UTF-8 behavior — the host never guesses an encoding.
`write-hook.ts` performs the same inversion for the built-in `write` lane
without the staging step (the tool writes UTF-8, then the hook re-encodes).

## Guidance

`dsh/guidance.ts` registers the three hashline prompt sections per agent and
materializes the editable override home at
`<DSH_HOME>/plugins/dsh-hashline-edit/guidance/`. On first boot it seeds the
shipped presets (`standard`, `ptc`, `minimal`, `cordis`) plus the stable
`default` fallback, never overwriting an existing file. A deployment without an
`agentPresets` service resolves the `default` preset, so override files still
seed and apply; a composed preset always wins when the service names one.
Blank files are healed with the seeded default and malformed fences fall back to
the compiled default; only the three sections are registered.

## Write hook

`dsh/write-hook.ts` leaves the host's built-in `write` in place and integrates
around it with two `tools` listeners:

- `tools/pre-execute` runs the served-echo guard: a `write` whose payload
  reproduces a served `HASH│content` row is refused (or accepted for a literal
  declaration), and the refusal serves the current rows.
- `tools/post-execute` first re-encodes the written UTF-8 bytes to the file's
  recorded encoding when one exists, then auto-reads the file on the read
  tool's seam (governed decode, snapshot materialization, leases) and appends
  the anchored rows under `--- Auto-read (hashline anchors) ---`, so a
  following `edit` needs no separate `read`.

## Shell view and hook

`dsh/shell-view.ts` turns a whitelisted `pwsh`/`bash` file view into anchored
rows for the same file on disk. It admits only commands whose output is the
file's own lines (`Get-Content`/`type`/`cat`, a `Select-Object -First|-Last|-Skip`
bound, the `-Skip N -First M` window in either order, `Select-String`, and `rg`
with an explicit single file). `align` maps stdout lines to 1-based disk line
numbers with a strictly increasing, unique match; search output's own `LINE:TEXT` /
`PATH:LINE:TEXT` hints are used when present. `plan` then serves the aligned
lines through the read tool's seam (governed decode, stat adoption, snapshots,
leases), prefixes the shared `[Bash view: …]` page header built by
`src/file-content/served-header.ts`, and returns `HASH│content` rows.

`dsh/shell-hook.ts` installs this as a `tools/post-execute` listener for the
`pwsh` and `bash` tools. Only a successful, untruncated foreground stdout whose
view aligns uniquely is rewritten (only `stdout.text` changes; every other
value field is copied); a failed call, truncated capture, unmodelled command —
including a `;` statement or a `$var` path — or ambiguous alignment passes the
raw output through untouched. The hook never guesses.

## Metrics

`dsh/metrics/events.ts` is the optional JSONL sink, gated by
`DSH_HASHLINE_METRICS=<file>`; no variable means no sink and no allocation on
the tool path. `instrument.ts` emits events for `read`, `edit`, `undo_last_edit`
and rewritten `shell_view` calls with exact character counts, path, outcome,
duration, served/changed lines and rejection/retry codes. (`write` is a declared
tool key, but the built-in write lane does not emit a separate event.)
`dsh/metrics/summary.ts` is the offline summarizer:

```sh
node dsh/metrics/summary.ts <events.jsonl> [--out <summary.json>] [--chars-per-token 4]
```

It reports per-tool count, ok-rate, p50/p95/max latency, character volume, a
token estimate, a rejection-code histogram and retry counts. Telemetry is
observability only: a missing, disabled or throwing sink never fails a call.

## Build and packaging

The package is the dsh bundle: `name` is `dsh-hashline-edit`, `dsh.bundle.patch`
points at `cordis.patch.yml`, and `main`/`types`/`exports` point at the build
output under `lib/` (gitignored; run the build before installing or packing).

```sh
pnpm run build   # node scripts/build-dsh.mjs
```

`scripts/build-dsh.mjs` produces both artifacts and enforces the packaging
contract:

- `lib/index.js` — one ESM bundle from `dsh/index.ts`. Node builtins,
  `@deepseek-ai/*` and the core's runtime dependencies (`diff`, `file-type`,
  `iconv-lite`, `typebox`, `unbash`, `web-tree-sitter`, `xxhash-wasm`) stay
  external; the pi utility package is aliased to `dsh/host-compat.ts` so the
  bundle neither ships nor imports pi. The build fails on an inlined
  `node_modules` input, any `@earendil-works` reference, or a bare import
  outside the allowlist.
- `lib/types/**` — declaration output from `tsconfig.dsh.json`.

The bundle resolves prompt files with `new URL("../prompts/...", import.meta.url)`,
so `prompts/` must sit next to `lib/` in the installed package; it is in
`files`. `src/` also ships because the upstream packaging contract test scans
the sources it names against the published file list.

### tsconfig split

`tsconfig.json` stays the full upstream program (extension entry, `src/**`,
`test/**`, `dsh/**`) so the upstream suite keeps its type baseline.
`tsconfig.dsh.json` is the dsh build program: it includes only
`dsh/index.ts` + `dsh/host-compat.ts`, excludes the pi extension entry and the
pi-coupled adapters (`src/read.ts`, `src/edit.ts`, `src/edit-render.ts`,
`src/tui-presenter.ts`, `src/search-hook.ts`, `src/store-janitor.ts`,
`src/lifecycle-hooks/**`, `src/write-hook.ts`), and maps
`@earendil-works/pi-coding-agent` to `dsh/host-compat.ts`. `pnpm run typecheck`
runs both programs.

### Install smoke

Install the local package into a throwaway profile, then boot it:

```sh
dsh plugin --profile scratch-hashline add <repo path>
dsh --profile scratch-hashline --dump-config    # the bundle row is composed
dsh --profile scratch-hashline "<task>"          # headless boot exercises the tools
```

The dsh loader reads the package through `exports`/`main`, so the build must run
first. Deleting the profile directory removes the profile; guidance files the
plugin materializes live under `<DSH_HOME>/plugins/dsh-hashline-edit/` and are
shared between profiles.

## Windows-only boundary

This branch targets Windows only (see `dsh/UPSTREAM.md`). The Windows suite is
the gate:

```sh
pnpm run test:win   # vitest.config.windows.ts
```

Suites excluded there carry the reason they cannot run on Windows; that list
must shrink, never grow. The deliberate Windows adaptations in the upstream
tree (esbuild entry via `process.execPath`, SQLite handle close on open-hook
failure, platform-aware test expectations) are listed in `dsh/UPSTREAM.md`.

## ctx.fs deferral (M6)

The M5 bridge deliberately covers reads only. Mutation seams (`writeAtomic`,
the mutation engine, `edit`, `undo_last_edit`) stay on the local `node:fs` seam
until M6, because a remote or sandboxed backend needs target-keyed store state
and versioned writes that the read-only `CoreReadIo` port does not provide
(`src/io-port.ts`). When a `ctx.fs` bridge is mounted, a mutation target that
the local `FileIO` cannot reach fails closed with `E_NOT_FOUND` instead of
falling through to a local path mismatch.
