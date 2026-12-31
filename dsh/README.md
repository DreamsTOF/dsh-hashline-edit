# dsh adapter

This directory is the DeepSeek Harness (dsh) host layer for the hashline core.
It is **ours**: upstream merges never touch it, and nothing here may be merged
back into `src/`.

## Boundary

| Area | Owner | Rule |
| --- | --- | --- |
| `src/**` | hashline engine core derived from `pi-better-edit` | Semantic source. Port behavior by merging upstream; do not fork logic here. |
| `index.ts` | upstream | pi extension entry. Excluded from the dsh build. |
| `dsh/**` | this repo | dsh wiring only: tool registration, fs bridge, UTF-8-only admission, sandbox, guidance, shell integration, write integration, metrics. |

The rule of thumb: if a change would be meaningful to a pi user, it belongs in
`src/` and should go upstream. If it only exists because dsh has different
services, it belongs here.

## Layout (M5)

| Path | Purpose |
| --- | --- |
| `contracts.ts` | Shared lane contract: `ToolContext`, `FileIO`, `FileStat`, `SandboxArgs`, `SandboxDecision`, `SandboxController`, `ToolDependencies` (`io`, `sandbox`, optional `coreIo` and `metrics`), `ToolDefinitionFactory`. |
| `fs.ts` | Local `node:fs/promises` implementation of `FileIO` with boundary validation (absolute path, null byte, access-mode bitmask), the two M5 `CoreReadIo` bridges (`createCoreReadIo(io)` over the local seam and `createCtxFsCoreReadIo(fs)` over a mounted `ctx.fs`), and the observation channel (`createCtxFsObservations`): `fs/observed` publication plus `fs/write-intent` dispatch, both fail-open. |
| `sandbox.ts` | `FsSandboxController`: the `sandbox_permissions`/`justification` escalation fields, per-call policy resolution, approval choreography and denial-marker mapping. |
| `index.ts` | Cordis plugin entry. Resolves the ten volatile keys (`read`, `applyPatch`, `edit`, `rg`, `writeAutoRead`, `tools`, `msysAdapter`, `rgPath`, `bashProxy`, `outputFormat`), listens for `agent/created` and, in the default `anchored` output format, installs the enabled tools (`read`, whichever of `apply_patch`/`edit` are on, and the `rg` tool when `rg` is on) plus guidance, the native hide layer and write/shell integration on the agent's own scope inside `agent.ctx.effect`; builds one `CoreReadIo` per agent. In `native` the format gate turns the anchor editor surfaces off — no `read`/`apply_patch`/`edit`, no native-editor hide, no guidance for them and no write/shell hook — so the host's own `read`/`edit`/`apply_patch` serve the model; `rg` is format-independent: it registers in both formats whenever the `rg` switch is on and keeps the native `grep` hidden through the hide layer ([ADR-0039](docs/adr/0039-native-mode-pure-host-passthrough.md)). No tool is ever registered at root scope — the root mirrors the guidance sections only — so a switch change cannot leave a stale tool definition for an agent to inherit. One `loader/volatile-update` listener reconciles every live agent: dispose, then re-install with the new switches. |
| `output-format.ts` | The two-value `outputFormat` key (`anchored` default, `native`): `OUTPUT_FORMATS`, `OutputFormat`, `DEFAULT_OUTPUT_FORMAT` and `outputFormatValue`, which unwraps a host volatile reference and falls back to `anchored`. The key selects whether the anchored editor toolset is mounted or the plugin is a host pass-through for the file editors; `rg` stays registered in both formats ([ADR-0039](docs/adr/0039-native-mode-pure-host-passthrough.md)). |
| `bash-proxy.ts` | The proxy overlay for the bundled `msys_bash` shell: `DEFAULT_BASH_PROXY` (`http://127.0.0.1:7897`), `resolveBashProxy` (a volatile-unwrapped `bashProxy` → validated `http(s)` URL; `""` off; invalid flagged) and `bashProxyEnv` (both-cased `http_proxy`/`https_proxy`/`all_proxy`, a loopback-merged `no_proxy`, and `NODE_USE_ENV_PROXY=1`; lowercase written last for the Windows case fold). `compact-tools.ts` hands the getter to the vendored mount, whose `resolveExecution` merges it over the child env on every command. |
| `msys/` | The `msys_bash` command adapter mounted through `compact-tools.ts` on `liveConfig.msysAdapter` (the row's `msysAdapter` switch is read live per command): `adapter.ts` (hooks: timeout aliases, workdir resolution, command planning, env, collector, hints), `command-parser.ts` (fail-open bash-lite parser), `path-map.ts` (POSIX↔Windows mapping), `windows-tools.ts` (executable classification and per-tool argument rules), `env.ts` (encoding pins and child PATH curation), `encoding.ts` (UTF-8/GBK/UTF-16 detection), `collector.ts` (tail/spill raw-byte collector), `shims.ts` (idempotent missing-command shim materializer). |
| `client/index.tsx` | The Plugins-page settings card: the five tool switches (`read`, `applyPatch`, `edit`, `rg`, `writeAutoRead`) plus a separate Output format two-segment selector (`anchored` / `native`), saved through the host row form's path operations; the `read`/`applyPatch`/`edit`/`writeAutoRead` switches are disabled while `native` is selected (`rg` stays live). |
| `tools/` | `read` / `apply_patch` / `edit` registration and payload mapping. `read.ts` also owns the strict-UTF-8 serve helpers the shell view reuses, the per-agent read-expansion provider and the folded-view admission and page rendering (`read-folded.ts`); `apply-patch.ts` maps the one-string patch payload onto the v4 pipeline and publishes its multi-file observations; `edit.ts` admits the upstream `{ file, edits[] }` payload (including the `indent` and `expand` modifiers) and projects its diffs. |
| `rg/` | The system-`rg` search surface, registered in both output formats when the `rg` switch is on: `cli.ts` locates and spawns the `rg` executable (no shell, 30 s budget, 8 MB capture ceiling), `command.ts` owns argument admission and the `--json` transport, `view.ts` renders the model-facing text and the search-card metadata, `tools.ts` builds the `rg` definition on the native grep's value shape so the shell hook's grep view still serves the rows in `anchored`; in `native` the renderer ignores any `hash` and always emits unanchored line-numbered text, and the description switches to its native wording. |
| `guidance.ts` | The five static prompt sections (`tool:read`, `tool:rg`, `tool:write`, `tool:apply_patch`, `tool:edit`) with compiled default orders 1100 / 1500 / 1300 / 1350 / 1360, each bound to the harness slot it shadows (`TOOL_READ`, `TOOL_GREP`, `TOOL_WRITE`, `TOOL_APPLY_PATCH`, `TOOL_EDIT`). Text is read from `prompts/*.md` at load time; there are no runtime override files. Sections register only for enabled tools, with `tool:write` following either mutation switch; `tool:rg` registers in both formats and renders `prompts/rg-guidelines-native.md` when `outputFormat` is `native`, while in `native` no read / write / apply_patch / edit section is registered ([ADR-0039](docs/adr/0039-native-mode-pure-host-passthrough.md)). |
| `write-hook.ts` | Built-in `write` integration, installed only in `anchored`: the served-echo guard plus the post-write auto-read over the strict-UTF-8 read seam (`--- Auto-read (hashline anchors) ---` with leases), and the post-write `fs/observed` publication that keeps the host's read-before-write guard satisfied. |
| `shell-view.ts` | The pwsh/bash shell-view planner: parse a whitelisted read-only file command, align its stdout to disk lines, then serve the aligned lines through the read tool's seam. |
| `shell-hook.ts` | The `tools/post-execute` listener, installed only in `anchored`, that rewrites a successfully captured foreground shell-view stdout with the anchored rows, and a `grep` result with the served match rows; every failure or ambiguity passes the raw output through. |
| `host-compat.ts` | Host shim for the host-neutral utilities the core imports from pi (`formatSize`, `truncateHead`, `withFileMutationQueue`); aliased in by the dsh build only. |
| `metrics/` | JSONL tool-call telemetry (`events.ts`), the boundary instrumentation (`instrument.ts`), the global `tools/execute` observer (`observer.ts`) and the offline summarizer (`summary.ts`). |
| `baseline/` | Milestone measurement baselines M0–M5. |

`undo_last_edit` is retired: no model tool, prompt, config switch or client toggle remains. Core undo rows still accompany every mutation for recovery, but the tool surface is `read`, `apply_patch` and `edit`.

## Host plugin contract

`dsh/index.ts` exports the standard Cordis plugin surface:

- `name = "dsh-hashline-edit"` — loader diagnostics.
- `inject = ["agents", "tools", "systemPrompt"]` — the per-agent installer, the tool registry and the guidance registry. Optional services (`fs`, `sandboxPolicy`, `approval`) are read with
  `ctx.get(...)` so a composition without them still loads.
- `apply(rootCtx, config?)` — subscribes to `agent/created`; each agent is
  installed at most once and every registration lives in that agent's own
  effect. In `anchored` the built-in `read` is shadowed when `read` is on,
  `apply_patch` and `edit` register independently from their switches, the native
  `apply_patch`, `edit` and `str_replace_editor` are hidden (see
  [Native tool hiding](#native-tool-hiding)), and while `rg` is on the native
  `grep` and its `tool:grep` brief are hidden through the same lane and the
  replacement owns the `tool:rg` brief. In `native` none of the editor stack is
  installed: no `read`/`apply_patch`/`edit`, no native-editor hide, no guidance
  for them, no write hook or shell hook, so the host's own `read`/`edit`/`apply_patch`
  serve the model; `rg` still registers and, when on, the hide layer denies only the
  native `grep` ([ADR-0039](docs/adr/0039-native-mode-pure-host-passthrough.md)).
  The host's built-in `write` stays visible and, in `anchored`, is integrated by
  `write-hook.ts`. Every registration unwinds on disposal.

The lane module contract is fixed by `contracts.ts`:
`dsh/tools/read.ts` exports `buildReadTool`, `dsh/tools/apply-patch.ts`
exports `buildApplyPatchTool`, and `dsh/tools/edit.ts` exports
`buildEditTool`; each is a `ToolDefinitionFactory` returning one `defineTool`
definition named `read`, `apply_patch`, or `edit`. `dsh/host.test.ts` pins the registration names
against a fake agent context.

## Switches and mutation profiles

`Config` exports ten volatile keys: the booleans `read` (default `true`), `applyPatch` (default `true`), `edit` (default `false`), `rg` (default `true`), `writeAutoRead` (default `false`), `tools` (default `true`) and `msysAdapter` (default `true`), the strings `rgPath` (default `""`) and `bashProxy` (default `http://127.0.0.1:7897`), and the two-value selector `outputFormat` (`"anchored"` default, or `"native"`). Saving a key writes the running reference and emits one instance-local `loader/volatile-update`; the plugin re-mounts the root guidance mirror and every live agent, so a change takes effect without a rebuild, reload or restart.

- In `anchored`, `read` registers the read tool and its shell/grep views (bare `HASH│content` rows). Ignored in `native`.
- In `anchored`, `applyPatch` registers `apply_patch` and `edit` registers `edit`. Ignored in `native`.
- `rg` registers the system-`rg` search tool and hides the native `grep` and its brief in both output formats; `rgPath` pins the executable it spawns. In `anchored` the grep view serves its matches; in `native` the tool returns unanchored line-numbered text and its brief switches to the native wording.
- `outputFormat` selects `anchored` (default: the hashline read/apply_patch/edit/rg stack, native hide layer, guidance, write hook and shell hook above) or `native` (host pass-through for the file editors: no `read`/`apply_patch`/`edit`, no native-editor hide, no guidance for them, no write/shell hook, and the `read`/`applyPatch`/`edit`/`writeAutoRead` switches are ignored; `rg` still registers and keeps the native `grep` hidden) ([ADR-0039](docs/adr/0039-native-mode-pure-host-passthrough.md)).
- The write hook runs in `anchored` when `read`, `applyPatch` or `edit` is on; `rg` and `writeAutoRead` alone do not install it. It is not installed in `native`.
- `tools` mounts the vendored `glob`/`glob_result`/`msys_bash` bundle and its program-output denoise layer; it defaults on, is Windows x64 only, and mounts only in a real host root (with `inject` and a `tools` service).
- `msysAdapter` enables the `msys_bash` command adapter: command-aware POSIX→Windows path conversion for Windows-native tools only, `timeoutMs`/`timeout`/`timeout_ms` handling, `/tmp`-aware workdir resolution, UTF-8/GBK/UTF-16 raw-byte output decoding, child-only PATH curation and shims, rewriting `powershell`/`powershell.exe` to `pwsh` (PowerShell 7) when the child PATH resolves it, and hints; off restores legacy path handling and host-collected UTF-8 streams live.
- `bashProxy` is the proxy overlay for the bundled `msys_bash` shell: every command inherits `http_proxy`/`https_proxy`/`all_proxy` (both casings), a `no_proxy` merged with `localhost`/`127.0.0.1`/`::1`/`[::1]`, and `NODE_USE_ENV_PROXY=1`. It defaults to `http://127.0.0.1:7897`; `""` disables the overlay so the inherited environment passes through, and a non-http(s) value is ignored with one warning. The getter is read per command, so a volatile save reaches the next `msys_bash` call without re-mounting the tool.
- With both mutation switches off in `anchored`, no write tool is registered; the native
  editors are still hidden and the host's built-in `write` stays visible. In `native` the native editors are not hidden (the hide layer runs only when `rg` replaces the native `grep`).

`rgPath` and `bashProxy` are the two string keys and neither is a switch: an empty `rgPath` uses the first runnable `rg` on `PATH` and a value pins one outside `PATH`; `bashProxy` defaults to `http://127.0.0.1:7897` and an empty value disables the bundled `msys_bash` proxy overlay. The Plugins-page card exposes the five tool switches (`read`, `applyPatch`, `edit`, `rg`, `writeAutoRead`) and a separate Output format two-segment selector (`anchored` / `native`); `rgPath`, `tools` and `bashProxy` are edited in the row's config block. Those nine keys are the whole configuration surface: the retired `codegraph`, `codegraphPath` and `diagnostics` keys are gone from the schema, so a profile override that still names them is refused ([ADR-0036](docs/adr/0036-bare-only-served-rows-and-remove-graph-diagnostics.md)); `outputFormat` is recorded in [ADR-0037](docs/adr/0037-output-format-native.md).

The two mutation switches form the three supported `anchored` profiles: apply_patch only,
both mutation tools, or edit only.

## Native tool hiding

In `anchored` the hide layer is installed for every agent, whatever the mutation
switches say: it always denies the native `apply_patch`, `edit` and
`str_replace_editor`, plus the native `grep` while `rg` is on; the `applyPatch`
and `edit` switches only change which replacement tools this bundle registers.
In `native` the hide layer is installed only when `rg` is on, and it denies only
the native `grep` (the three native editors stay visible); the `tool:grep` brief
is cleared and the replacement owns the `tool:rg` brief
([ADR-0039](docs/adr/0039-native-mode-pure-host-passthrough.md)).
The host's built-in `write` is never hidden.

This bundle's own registered names are removed from the filtered set: the
scope-local registration survives a same-name deny on the inherited native
definition, so the visible tool is exactly the replacement that was registered.
The assembly transform and the execution guard use only the hidden native names.

Three seams back the restriction: `tools.restrict({ deny })` removes the hidden
schemas, `system-prompt/assemble` drops the hidden tools' guidance/PTC member
blocks, and `tools.guard` rejects a residual binding at execution time.

## Presentation descriptors

The registered tool definitions declare `presentCall`, `presentResult` and
`output.presentationMeta`, so a host-local presentation consumer can render a
file card or a diff card without re-reading the tool payload. The read window
descriptor covers 400 lines and its line numbers are the lines the page rendered —
the plugin's served rows in `anchored` — and the
apply_patch/edit hunk descriptors are capped at 24 hunks and 8 KiB per side;
an over-budget block is dropped whole (never truncated mid-hunk), and a single
side longer than 2048 characters ends in `… (truncated)`.

The dsh Web Client does not consume `presentCall`/`presentResult` (host README,
Web Client section, line 89); a client-side card needs a `tool.call.toolview`
registration plus a client entry point, which this repository does not ship yet.
Until then the descriptors are inert on the Web Client and available to
host-local consumers.


## ctx.fs bridge (M5: read-only)

The **read path** accepts the core's injected `CoreReadIo` port: `prepareFile`,
`loadFileKindAndText`, `decodeNormText`, `valAccess` and `readBytes` all take
an optional port and keep their `node:fs` default. `dsh/index.ts` builds one
port per agent: `createCtxFsCoreReadIo` when a `ctx.fs` service is mounted,
otherwise the local `createCoreReadIo` over `FileIO`.

Detection reads the sniff window and every later chunk through
`CoreReadIo.readRange`. The dsh read tool still makes one whole-file
`readFile` call for strict-UTF-8 admission (`decodeUtf8Strict` takes complete
bytes), and the core then normalizes the complete text; those two whole-file
reads are bounded by `MAX_BYTES` and are the remaining `readRange` candidates
(incremental admission / normalized-text streaming). The UTF-8 round-trip oracle
also uses `readFile`, but only when a replacement character makes the decode
suspicious. `dsh/io-bridge.test.ts` pins that the local port produces the same
served rows as the node:fs path, that a fake `ctx.fs` target drives a served
read through the tool, and that detection streams through `readRange`.

Backend identity is deliberately opaque: `ctx.fs` does not expose `ino`/`ctime`,
so `fileStatsOf` returns `undefined`, ADR-0043 stat adoption is skipped for that
target, and the read path falls back to content hashing. Local `node:fs` still
supplies the same four stat fields and keeps today's adoption behaviour.

Mutation seams remain local-only. `writeAtomic`, the mutation engine and undo
history are not bridged (M6 needs target-keyed store state and versioned writes), and
when a `ctx.fs` bridge is mounted `apply_patch`/`edit` fail closed with
`E_NOT_FOUND` when the target is not reachable through the local `FileIO`
(`dsh/io-bridge.test.ts` covers both). The dsh read factory passes a
bridge-backed `readTextFile` into the read-expansion providers; the grammar
cache itself remains host-local. The grammar provider covers TypeScript/TSX,
Python, Go, Rust, Java and Vue through pinned tree-sitter wasm; Bash reuses the
existing `unbash` parser, so no bash grammar is fetched.

## UTF-8 admission

The host reads and writes UTF-8 only. `dsh/tools/read.ts` and `dsh/write-hook.ts`
call `decodeUtf8Strict` (`src/file-content/detection.ts`): a leading UTF-8 BOM
is stripped, then the bytes must pass a fatal UTF-8 decode. A non-UTF-8 target
is refused with `E_UNSUPPORTED_FILE` whose description names the path and tells
the model to ask the user how to handle the file. UTF-16/UTF-32 BOMs are still
classified by kind detection and named in that refusal (`UTF-16LE encoded
text`, …) rather than decoded.

The plugin's UTF-8-only admission applies to the tools it registers in `anchored`; in `native` the host's own `read` serves the file directly ([ADR-0039](docs/adr/0039-native-mode-pure-host-passthrough.md)).

The multi-encoding governance and its `apply_patch`/`edit` staging bridge are
gone: no `read({ encoding })` hint, no auto-guess gate, no per-target encoding
memo, no save-side re-encode and no lossy-degrade warning. The core's own UTF-8
behavior is the only path for `apply_patch`/`edit`; a file whose bytes do not
round-trip UTF-8 is still refused by the core's mutation admission (`E_LOSSY_TEXT`).
`iconv-lite` is no longer a dependency.

## Guidance

`dsh/guidance.ts` registers five static prompt sections per agent, in this default order:
default order:

| Section | Default order | Registered when |
| --- | --- | --- |
| `tool:read` | 1100 | `read` is on |
| `tool:rg` | 1500 | `rg` is on |
| `tool:write` | 1300 | `applyPatch` or `edit` is on |
| `tool:apply_patch` | 1350 | `applyPatch` is on |
| `tool:edit` | 1360 | `edit` is on |

The text is read from `prompts/*.md` through `src/prompts.ts` when each section
registers. Injection is static: a section's text is resolved once at registration,
so the single control point is editing `prompts/*.md` and reloading the plugin —
there is no separate override file. A
registry that exposes `getSectionOrder` keeps each section in the harness slot it
shadows (`TOOL_READ`, `TOOL_GREP`, `TOOL_WRITE`, `TOOL_APPLY_PATCH`, `TOOL_EDIT`); otherwise
the compiled default order applies.

In `anchored` every section renders from its anchored `prompts/*.md` file. In `outputFormat: "native"` only `tool:rg` is registered, rendering `prompts/rg-guidelines-native.md`; no other section is registered, so the host's own tool briefs stay untouched ([ADR-0039](docs/adr/0039-native-mode-pure-host-passthrough.md)).

The `tool:apply_patch` and `tool:edit` briefs are symmetric: both address their
own tool only, neither names or prefers the other, and both use the
anchor width (`{{HASH_LEN}}` resolved from the build's `HASH_LEN`). The `tool:write` brief goes dark when the host's `write` is not
visible.

## Write hook

In `anchored`, `dsh/write-hook.ts` integrates the host's built-in `write` — which stays
visible — whenever `read`, `applyPatch` or `edit` is enabled (i.e. whenever an anchor
consumer exists), with two `tools` listeners. It is not installed in `native`
([ADR-0039](docs/adr/0039-native-mode-pure-host-passthrough.md)):

- `tools/pre-execute` runs the served-echo guard: a `write` whose payload
  reproduces a served `HASH│content` row is refused (or accepted for a literal
  declaration), and the refusal serves the current rows. It runs for every anchored write.
- `tools/post-execute` auto-reads the written file and appends its page: it reads on the read tool's seam (strict-UTF-8 admission, snapshot materialization, leases) and appends the anchored rows under `--- Auto-read (hashline anchors) ---` so a following `apply_patch` or `edit` needs no separate `read`, and it publishes `fs/observed` for the post-write version.

The host's `fs-observation-policy` only lets a built-in `write` replace an
existing file after this session has observed it. The plugin therefore publishes
`fs/observed` after every successful `read`, `apply_patch`, `edit`, anchored bash/grep
view and built-in write (the last one while the write hook is installed); in `native`
the plugin installs no hook or view, so it publishes nothing, and dispatches `fs/write-intent` before its own
mutations (`apply_patch`/`edit`; the built-in write dispatches the host's own
intent). Both paths are fail-open: a provider round-trip or listener that throws
only logs a warning and never changes the tool result.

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

A `grep`-shaped result (the native grep's, or this plugin's `rg` tool's) is the second
served surface: matches are grouped by file, each hit line is verified byte-for-byte
against the file on disk, and the grouped rows are served through the same
`serveFileLines` seam under `[Bash search (anchors)]`. The host's spill policy is
applied before the first lease: at most 250 matches and at most 12,500 inline
tokens (the host estimate `ceil(chars / 4) + 4`). A no-match or failed call, an
over-cap result, a forged/stale match line, or non-ascending coordinates passes
the original result through untouched with no lease.

In `outputFormat: "native"` the shell hook is not installed at all: the host's `pwsh`/`bash`/`grep` results reach the model untouched ([ADR-0039](docs/adr/0039-native-mode-pure-host-passthrough.md)).

## Metrics

`dsh/metrics/events.ts` is the optional JSONL sink, gated by
`DSH_HASHLINE_METRICS=<file>`; no variable means no sink and no allocation on
the tool path. The plugin installs a global `tools/execute` observer
(`dsh/metrics/observer.ts`) on the agent's own scope, so every host tool call is
recorded under its own name — the built-in `write`, `pwsh`, `grep`, … — while
the tools this plugin defines keep their richer boundary events (the
observer skips them to avoid double counting). `shell_view` is emitted only when
the hook rewrites a result — never in `native`, where the hook is not installed.

Every event carries `attempt`: a call that follows a failed call for the same
target (the path, or the command when no path exists) reports its 1-based
position in the retry chain; the first call omits it. The pre-change baseline of
the observed channel is `dsh/metrics/pre-w1-observed-baseline.json`.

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
  `unbash`, `web-tree-sitter`, `xxhash-wasm`) stay external; there is no pi
  runtime dependency. The build fails on an inlined `node_modules` input, any
  `@earendil-works` reference, or a bare import outside the allowlist.
- `lib/types/**` — declaration output from `tsconfig.dsh.json`.

The bundle resolves prompt files with `new URL("../prompts/...", import.meta.url)`,
so `prompts/` must sit next to `lib/` in the installed package; it is in
`files`. `src/` also ships because the upstream packaging contract test scans
the sources it names against the published file list.

### tsconfig split

`tsconfig.json` is the full program (`src/**`, `test/**`, `dsh/**`) so the
engine and host suites keep one type baseline. `tsconfig.dsh.json` is the dsh
build program: it includes only `dsh/index.ts` + `dsh/host-compat.ts` and
excludes tests. The pi-coupled adapters have been removed, so no `paths` alias
is needed; `dsh/host-compat.ts` remains as a thin re-export of
`src/host-utils.ts` for any historical import. `pnpm run typecheck` runs both
programs.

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
the mutation engine, `apply_patch`, `edit`) stay on the local `node:fs` seam
until M6, because a remote or sandboxed backend needs target-keyed store state
and versioned writes that the read-only `CoreReadIo` port does not provide
(`src/io-port.ts`). When a `ctx.fs` bridge is mounted, a mutation target that
the local `FileIO` cannot reach fails closed with `E_NOT_FOUND` instead of
falling through to a local path mismatch.