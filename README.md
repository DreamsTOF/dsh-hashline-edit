# dsh-hashline-edit

Hash-anchored file editing for [DeepSeek Harness](https://github.com/deepseek-ai) (dsh) on Windows.

`dsh-hashline-edit` is a dsh bundle that shadows the host's built-in `read` and `edit` tools with hashline equivalents and adds `undo_last_edit`. Every line a served read shows carries a stable 4-character base62 anchor (`A–Z`, `a–z`, `0–9`) derived from the file's canonical path and the line's content. An edit names two anchors and new text; it never re-types existing code. Anchors for unchanged lines stay stable across edits, and every successful edit returns fresh anchors for the changed lines, so chained edits need no re-read.

The semantic core is the [pi-better-edit](https://github.com/Rianico/pi-better-edit) v2.16.0 hashline engine (MIT). The `dsh/` tree is this repository's DeepSeek Harness host layer: tool registration, filesystem bridge, UTF-8-only admission, prompt guidance, shell integration, write integration and telemetry. See [`dsh/README.md`](dsh/README.md) for the host-layer map.

## Requirements

| Requirement | Version |
| --- | --- |
| OS | Windows — this branch targets Windows only (see [`dsh/UPSTREAM.md`](dsh/UPSTREAM.md)) |
| Node.js | ≥ 24.0.0 |
| pnpm | 12.x |
| DeepSeek Harness | plugin-capable build; the repository is developed against `@deepseek-ai/dsh-*@0.2.1-rc.2` |

## Install

Build the plugin first: the dsh loader reads the package through `exports`/`main`, and `lib/` is gitignored.

```sh
pnpm install
pnpm run build
dsh plugin add <path-to-repo-or-tgz>
```

To keep the install isolated, use a throwaway profile:

```sh
dsh plugin --profile scratch-hashline add <path-to-repo>
dsh --profile scratch-hashline --dump-config   # the bundle row is composed
```

For a tarball, pack first and add the archive:

```sh
pnpm pack
dsh plugin add ./dsh-hashline-edit-0.1.0.tgz
```

The bundle ships `lib/index.js` plus `lib/types/**`; `prompts/` must sit next to `lib/` in the installed package (it is in `files`). Guidance override files are materialized under `<DSH_HOME>/plugins/dsh-hashline-edit/guidance/` and are shared between profiles.

## The anchored model

A served read looks like this (`│` is U+2502, the separator):

```text
ve7x│function calculateTotal(items: CartItem[]): number {
szJx│  let total = 0;
kQmx│  for (const item of items) {
m2zX│    total += item.price;
d2xX│  }
p9rX│  return total;
a1bX│}
```

Copy only the 4 characters before `│` into `anchor_from` / `anchor_to`. An edit targets an inclusive range and returns a diff whose modified and context rows carry fresh anchors:

```text
- szJx│  let total = 0;
- kQmx│  for (const item of items) {
- m2zX│    total += item.price;
+w4kQ│  let total = items.reduce((sum, item) => sum + item.price, 0);
  d2xX│  }
```

Served anchors are leased per session and per file. A stale, unknown, retired or foreign anchor is refused with a `[MODEL] [E_*]` message; range refusals return the current rows as a fresh read (`Current range (fresh read):`) so the model can retry from the rejection alone. An ordinary refusal writes nothing; a foreign-source cut is ordered and repair-backed rather than filesystem-atomic across a crash.

## Tools

### `read`

```ts
read({
  path: string,                 // relative or absolute; the dsh tool takes `path`, not `file`
  offset?: number,              // 1-indexed start; a bare offset reads a window (default limit 50)
  limit?: number,
  windows?: Array<                // up to 16 disjoint windows in one call
    | { offset: number; limit: number }
    | { around_anchor: string; radius?: number }   // radius defaults to 10
  >,
  mode?: "served" | "verbatim", // default "served"
})
```

- **Served mode** returns one `HASH│content` row per line and records every shown row as a lease for this session. A windowed read also includes a `[Lines A-B of N total]` page header. Every row shown is usable by one subsequent edit, even when the windows are far apart.
- **Verbatim mode** returns the same page as plain text with no anchors and serves nothing; an edit cannot target those lines.
- A small requested window — up to 61 lines after folding — may widen to its enclosing function, method, class, section or paragraph; a `[widened …]` note names the block that was served. Expansion applies in both modes. Languages: TypeScript/TSX, Python, Go, Rust, Java and Vue through pinned tree-sitter wasm grammars (fetched lazily and verified against a committed SHA-256), plus Bash through the existing `unbash` parser (no wasm). Vue widens a top-level `template`/`script`/`style` block without parsing embedded JS/TS. SQL is not supported: real migrations largely fail to parse and `.tql` is a Java template, not SQL (see [`docs/spec/sql-vue-feasibility-gate.md`](docs/spec/sql-vue-feasibility-gate.md)).
- `offset`/`limit` and `windows` are page requests, not anchors: only `served` output grants edit leases.

### `edit`

```ts
edit({
  file: string,                 // default target for items that omit `file`
  edits: [{
    file?: string,               // optional per-item target; falls back to the call's `file`
    anchor_from: string,        // bare 4-char anchor of the first range line (inclusive)
    anchor_to: string,          // bare 4-char anchor of the last range line (inclusive)
    text?: string,              // by-value content; "" deletes an in-place range
    text_ref?: {                // by-reference content from a served span
      anchor_from: string,
      anchor_to: string,
      file?: string,            // another served file (foreign-source copy/cut)
      mode: "copy" | "cut",     // required: copy keeps the source, cut retires the span
    },
    at?: "in-place" | "before" | "after",  // default "in-place"
  }],
  mode?: "general" | "literal", // "general" refuses served-row echoes; "literal" declares them intended
})
```

Each item carries exactly one of `text` or `text_ref`; supplying both or neither is refused. An item without `file` targets the call's top-level file; an item that names one may target another served file, so one call may edit several files. The whole call commits as one correlated transaction (pre-mirror, undo rows, ordered renames, all-or-nothing rollback, then per-file store commits) and a refusal leaves every file untouched. `before`/`after` insert at the range boundary and require a single-line resolved target. A foreign-source `cut` writes both files as one correlated transaction; `undo_last_edit` reverts both members. An edit never silently rewrites submitted text — a refused edit writes nothing.

The result is the core's unified diff with fresh anchors for the changed lines, so the next edit can chain from them without a `read`. The host's built-in `write` is not replaced: the plugin guards it against served-row echoes and appends an anchored auto-read so following edits can use its output.

### `undo_last_edit`

```ts
undo_last_edit({ path: string })
```

Restores the previous file content, BOM, line endings and original anchors from a snapshot-pinned undo record. The record survives agent restarts. A file changed externally after the edit is refused with `[E_UNDO_STALE]`. A correlated cut's undo restores every member of the transaction, not only the named path.

## Shell view

The plugin installs a `tools/post-execute` listener for the host's `pwsh`, `bash` and built-in `grep` tools. When the command is a whitelisted read-only file view, the captured stdout is replaced with the aligned file's `HASH│content` rows, and those rows are served (leased) exactly like a read — a following `edit` can use them with no re-read. A built-in grep result whose matches are proven against disk is served the same way (see the table below).

| Command shape | Served as |
| --- | --- |
| `Get-Content <file>`, `type <file>`, `cat <file>` | the file's lines |
| `Get-Content <file> \| Select-Object -First\|-Last\|-Skip <N>` | the bounded slice |
| `Get-Content <file> \| Select-Object -Skip N -First M` (either order) | disk lines N+1 through N+M |
| `Select-String <pattern> <file>` | the matched lines, with their line numbers |
| `rg <pattern> <file>` (explicit single file, no switches) | the matched lines, with their line numbers |
| built-in `grep` (`@deepseek-ai/dsh-tool-fs-search`) | the matched lines grouped per file, each row `HASH│content` |

The grep view applies the host's spill policy: at most 250 matches and at most 12,500 inline tokens (the host estimate `ceil(chars / 4) + 4`). A result over either cap, a failed call, a forged or stale match line, or non-ascending coordinates passes through byte-for-byte with no lease.

Alignment is strict: stdout lines are mapped to 1-based disk line numbers with a monotonic, unique match (search output's own line numbers are used as hints). Every served view is prefixed with the shared `[Bash view: <file> (lines a-b of N total)]` page header, so the positions the raw output used to name are not lost. Anything the view cannot prove — an unknown pipeline, a statement separator (`;`), a variable path (`$f`), a wildcard, formatted output, a truncated capture, a failed command — passes through byte-for-byte. The hook never guesses and never serves the wrong occurrence of a duplicated line.
## Encoding: UTF-8 only

The dsh host reads and writes UTF-8. Read admission is one rule with one exemption:

1. a leading UTF-8 BOM (`EF BB BF`) is stripped, so it never reaches an anchor;
2. the remaining bytes must be strict UTF-8.

A file that is not valid UTF-8 is refused with `[E_UNSUPPORTED_FILE]` naming the file path and telling the model to ask the user how to handle it — for example a GBK-encoded source file or a BOM-less UTF-16LE file. The host does not guess a code page, offers no reopen-with-encoding parameter, keeps no encoding/BOM memo, and does not re-encode on save. UTF-16/UTF-32 BOMs are still recognized by kind detection: they are named in the refusal (e.g. `UTF-16LE encoded text`) instead of being decoded. Convert a non-UTF-8 file with an external tool before editing it here.

The built-in `write` integration and `undo_last_edit` speak the same contract: they write UTF-8, and every file this plugin serves is UTF-8.
## Sandbox behavior

`edit` and `undo_last_edit` carry the host's optional escalation fields `sandbox_permissions` and `justification` only when a confining filesystem backend is mounted. `dsh/sandbox.ts` mirrors the built-in `@deepseek-ai/dsh-tool-fs` controller: it validates the field pairing, repeats the standing mode without approval, and resolves a strictly wider mode through the host's approval channel before touching the filesystem. A provider `FS_SANDBOX_DENIED` error is mapped to the standard model-facing denial marker plus escalation hint; other errors pass through unchanged.

### Host-side `0xC0000142` workspace-write finding

On this Windows host, the default `workspace-write` pwsh sandbox cannot start `pwsh`: `dsh-pwsh-sandbox` launches it through the Windows ACL restricted-token runner, and the child dies at process start with exit code `3221225794` (`0xC0000142`, `STATUS_DLL_INIT_FAILED`). It reproduces in a headless profile with **no hashline plugin installed**, so the failure belongs to `dsh-tool-pwsh` + `dsh-sandbox-windows-acl`, not to this plugin.

The M3/M4 smoke runs therefore used `DSH_PERMISSION_MODE=danger-full-access`; this is an environment setup requirement, not a plugin behavior. Evidence: `dsh/baseline/m4-behaviour.json` (`sandboxFinding`) and `dsh/baseline/m3.json`.

## Build and verify

| Command | What it does |
| --- | --- |
| `pnpm install` | install dependencies |
| `pnpm run build` | `node scripts/build-dsh.mjs`: bundle `lib/index.js` and emit `lib/types/**` from `tsconfig.dsh.json` |
| `pnpm run typecheck` | `tsc --noEmit` (full upstream program) and `tsc --noEmit -p tsconfig.dsh.json` (dsh build program) |
| `pnpm run test:win` | the Windows test suite (`vitest.config.windows.ts`); the primary gate for this branch |
| `pnpm test` | the default vitest suite |
| `pnpm run format` | `oxfmt --check .` (use `pnpm run format:fix` to write) |
| `pnpm run lint` | `oxlint .` + `knip --max-issues 0` |
| `pnpm run verify` | lint + format + typecheck + Windows coverage |

The build enforces its own packaging contract: host packages stay external, the pi utility package is aliased to `dsh/host-compat.ts` (the bundle must not reference pi), and no bare import outside the allowlist can slip in. See [`dsh/README.md`](dsh/README.md#build-and-packaging).

## Error and warning codes

Every refusal carries a bracketed code; `src/domain-errors.ts` is the source of truth. `E_*` are refusals (nothing is written), `W_*` are warnings carried beside an accepted result.

| Code | Meaning |
| --- | --- |
| `[E_ACCESS]` | The filesystem denied access to the target path. |
| `[E_BAD_PAYLOAD]` | Malformed or unknown tool payload; nothing is written. |
| `[E_BATCH_ABORT]` | A batch item failed; the whole batch was not applied. |
| `[E_EMPTY_RANGE]` | The edit would empty a non-empty file; use `write`. |
| `[E_FOREIGN_ANCHOR]` | The anchor belongs to a different file. |
| `[E_INTERNAL_INVARIANT]` | An internal invariant was violated. |
| `[E_LARGE_FILE]` | The file exceeds the served line or byte budget. |
| `[E_LOSSY_TEXT]` | The file's bytes do not round-trip through UTF-8; editing would corrupt it. |
| `[E_MALFORMED_ANCHOR]` | The anchor token cannot be parsed. |
| `[E_NOOP_LOOP]` | Repeated identical no-op edits; refused with the current range served. |
| `[E_NOT_FOUND]` | The target file does not exist or is unreachable. |
| `[E_PATCH_SYNTAX]` | The apply_patch text is not valid syntax; nothing is written. |
| `[E_STALE_ANCHOR]` | A boundary anchor no longer resolves against the file. |
| `[E_STALE_RANGE]` | The served range changed between serve and edit. |
| `[E_SUSPICIOUS_TEXT]` | The replacement reproduces served anchor text (a copied `HASH│` echo). |
| `[E_TARGET_LOST]` | The target line identity can no longer be resolved. |
| `[E_UNDO_REVERT_FAILED]` | A correlated revert failed mid-way; a repair run finishes it. |
| `[E_UNDO_STALE]` | The undo record is stale relative to the file. |
| `[E_UNDO_UNAVAILABLE]` | There is no undo history for the path. |
| `[E_UNIQUE_MATCH]` | A fragment hunk matched zero or multiple places; candidates are served back. |
| `[E_UNKNOWN]` | An unclassified failure; the message carries the cause. |
| `[E_UNKNOWN_ANCHOR]` | The anchor was never served in this session. |
| `[E_UNSUPPORTED_FILE]` | Binary, image or directory targets are not editable text; a non-UTF-8 file is refused with its path and an instruction to ask the user how to handle it. |
| `[E_UNVERIFIED_RANGE]` | The range interior cannot be verified (never served). |
| `[W_LITERAL_BYPASS]` | Literal `HASH│` bytes were written through `edit` and accepted with a warning. |
| `[W_NEVER_SERVED_SHAPE]` | A never-served hint was attached to an accepted edit. |
| `[W_NOOP]` | The edit produced no content change and was accepted as a no-op. |
| `[W_NOOP_INSERT]` | An insert-shaped edit produced no change. |
| `[W_REVERSED_ANCHORS]` | Boundaries were reversed and healed. |
| `[W_SERVED_PREFIX_MISMATCH]` | A served prefix does not match; fresh rows were served. |
| `[W_UNICODE_LITERAL]` | A Unicode literal in the payload looks like a copied anchor. |

Range-family rejections render their current-row evidence exactly once: the headline plus one `Current range (fresh read):` block. A single-line anchor pair (`anchor_from` equals `anchor_to`) is listed once, and the distinct-anchor lists de-duplicate. `[E_UNKNOWN_ANCHOR]` and `[E_FOREIGN_ANCHOR]` also name each distinct anchor once.

## Current limitations

- **Mutation stays on the local `node:fs` seam.** The read path consumes a `CoreReadIo` port (local or mounted `ctx.fs`), but `writeAtomic`, the edit engine and undo remain local-only. `edit` and `undo_last_edit` fail closed with `E_NOT_FOUND` when the target is reachable only through `ctx.fs`. A full mutation bridge needs target-keyed store state: the host's `ctx.fs` already exposes versioned `writeText`/`editText` in `0.2.1-rc.2`, but the snapshot/lease store still keys on absolute paths and local stat identity (M6, see [`dsh/README.md`](dsh/README.md#ctxfs-deferral-m6)).
- **UTF-8 only.** Non-UTF-8 files are refused on read and must be converted with an external tool; the plugin does not decode legacy code pages, does not re-encode on save, and keeps no encoding state.
- **Windows-only.** The branch targets Windows; POSIX-only suites are excluded in `vitest.config.windows.ts`, and that exclusion list must shrink, never grow (see [`dsh/UPSTREAM.md`](dsh/UPSTREAM.md)).

## Repository layout

| Path | Role |
| --- | --- |
| `src/` | upstream pi-better-edit core (semantic source; upstream fixes are picked selectively, see [`dsh/UPSTREAM.md`](dsh/UPSTREAM.md)) |
| `dsh/` | DeepSeek Harness host layer — the only code that differs from upstream; map in [`dsh/README.md`](dsh/README.md) |
| `dsh/UPSTREAM.md` | upstream sync cursor, policy and Windows adaptation patches |
| `dsh/baseline/` | milestone measurement baselines (M0–M5) |
| `scripts/build-dsh.mjs` | dsh bundle builder and packaging guards |
| `tsconfig.dsh.json` | dsh build typecheck/declaration program |

## Upstream attribution

The hashline engine is [**pi-better-edit**](https://github.com/Rianico/pi-better-edit) by [Rianico](https://github.com/Rianico), used under the MIT license and synced at upstream `673964c` (`v2.16.0`; see [`dsh/UPSTREAM.md`](dsh/UPSTREAM.md)). This repository is a self-maintained fork: upstream is the semantic source of the hashline core and a place to pick bug-fix commits from, recorded in `dsh/UPSTREAM.md`; there is no commit-for-commit sync promise. The `dsh/` adapter is ours, is never merged upstream, and contains only host wiring.

## License

[MIT](LICENSE)
