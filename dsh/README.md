# dsh adapter

This directory is the DeepSeek Harness (dsh) host layer for the hashline core.
It is **ours**: upstream merges never touch it, and nothing here may be merged
back into `src/`.

## Boundary

| Area | Owner | Rule |
| --- | --- | --- |
| `src/**` | upstream `pi-better-edit` | Semantic source. Port behavior by merging upstream; do not fork logic here. |
| `index.ts` | upstream | pi extension entry. Excluded from the dsh build. |
| `dsh/**` | this repo | dsh wiring only: tool registration, fs bridge, sandbox, encoding governance, guidance, metrics. |

The rule of thumb: if a change would be meaningful to a pi user, it belongs in
`src/` and should go upstream. If it only exists because dsh has different
services, it belongs here.

## Layout (M1)

| Path | Purpose |
| --- | --- |
| `contracts.ts` | Shared lane contract: `ToolContext`, `FileIO`, `FileStat`, `SandboxArgs`, `SandboxDecision`, `SandboxController`, `ToolDependencies`, `ToolDefinitionFactory`. |
| `fs.ts` | Local `node:fs/promises` implementation of `FileIO` with boundary validation (absolute path, null byte, access-mode bitmask). |
| `sandbox.ts` | `FsSandboxController`: the `sandbox_permissions`/`justification` escalation fields, per-call policy resolution, approval choreography and denial-marker mapping. |
| `index.ts` | Cordis plugin entry. Listens for `agent/created` and installs the three tools plus guidance/write integration on the agent's own scope inside `agent.ctx.effect`. |
| `tools/` | `read` / `edit` / `undo_last_edit` registration and payload mapping (read and edit lanes). |
| `guidance.ts` | Per-preset prompt sections for the three tools (platform lane). |
| `write-hook.ts` | Built-in `write` echo guard and anchored-row echo (platform lane). |
| `host-compat.ts` | Host shim for the host-neutral utilities the core imports from pi (`formatSize`, `truncateHead`, `withFileMutationQueue`); aliased in by the dsh build only. |
| `metrics/` | JSONL tool-call telemetry and the offline summarizer (M0). |
| `baseline/` | M0 measurement baseline. |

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
suspicious.

Backend identity is deliberately opaque: `ctx.fs` does not expose `ino`/`ctime`,
so `fileStatsOf` returns `undefined`, ADR-0043 stat adoption is skipped for that
target, and the read path falls back to content hashing. Local `node:fs` still
supplies the same four stat fields and keeps today's adoption behaviour.

Mutation seams remain local-only. `writeAtomic`, the mutation engine and undo
are not bridged (M6 needs target-keyed store state and versioned writes), and
`edit`/`undo_last_edit` fail closed with `E_NOT_FOUND` when the target is not
reachable through the local `FileIO`. The dsh read factory passes a
bridge-backed `readTextFile` into the read-expansion providers; the grammar
cache itself remains host-local.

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
  `iconv-lite`, `typebox`, `unbash`, `xxhash-wasm`) stay external; the pi
  utility package is aliased to `dsh/host-compat.ts` so the bundle neither
  ships nor imports pi. The build fails on an inlined `node_modules` input, any
  `@earendil-works` reference, or a bare import outside the allowlist.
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
