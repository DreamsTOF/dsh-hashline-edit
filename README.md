# dsh-hashline-edit

Hash-anchored file editing for [DeepSeek Harness](https://github.com/deepseek-ai) (dsh) on Windows.

`dsh-hashline-edit` is a dsh bundle that shadows the host's built-in `read`, returning hash-anchored rows by default (`outputFormat: "anchored"`) or the host's native line-numbered page (`outputFormat: "native"`), and offers two write tools: `apply_patch` for Codex patch documents and `edit` for anchored range edits. In the default `anchored` format both write tools operate over the rows `read` serves. The native `apply_patch`, `edit` and `str_replace_editor` are hidden unconditionally while this bundle is installed; the `applyPatch`/`edit` switches only decide which replacement definitions this bundle registers, never the native hide state. The host's built-in `write` stays visible and is integrated by the write hook.

The semantic core is the [pi-better-edit](https://github.com/Rianico/pi-better-edit) v2.16.0 hashline engine (MIT), carried as an internal engine; the pi host integration has been removed. The `dsh/` tree is this repository's DeepSeek Harness host layer: tool registration, filesystem bridge, UTF-8-only admission, prompt guidance, shell integration, write integration and telemetry. See [`dsh/README.md`](dsh/README.md) for the host-layer map.

## Requirements

| Requirement | Version |
| --- | --- |
| OS | Windows — this branch targets Windows only (see [`dsh/UPSTREAM.md`](dsh/UPSTREAM.md)) |
| Node.js | ^24.22.3 or ≥ 26.13.1 |
| pnpm | 12.x |
| DeepSeek Harness | plugin-capable build; developed and tested against **DSH 0.4.0-alpha.1**; host packages are declared as peer dependencies with range `>=0.4.0-alpha.1` (no upper bound) |
| ripgrep (`rg`) | optional; needed only for the `rg` tool — the first `rg` on `PATH`, or pin one with `rgPath` ([rg](#rg)); without it the call returns install guidance instead of searching |

### Anchor width (3 or 4)

The anchor width is baked into the build. Set `PI_BETTER_EDIT_ANCHOR_WIDTH` when you build or pack:

- unset builds the 3-char default.
- `PI_BETTER_EDIT_ANCHOR_WIDTH=4 pnpm run build` (and `pnpm pack`) produces a fully 4-char artifact.

| Value | Anchor width | Usable space | Anchor generation |
| --- | --- | --- | --- |
| unset (default) | 3 chars | 238,328 (`62^3`) | 5 |
| `4` | 4 chars | 14,776,336 (`62^4`) | 6 |

The value is inlined into the bundle at build time (`esbuild define`), so the installed plugin never reads an environment variable at runtime — a 3-char build stays 3-char. The persisted store is keyed by the anchor generation (`6` at width 4, `5` at width 3, `200 + width` for any other width), so changing the build width is a hard cache miss (served rows are simply re-read), never a cross-width hit. Neither generation moved when the row gutter was retired: both are the values the bare anchor space already ran under, so every bare anchor a stored session served still resolves ([ADR-0036](docs/adr/0036-bare-only-served-rows-and-remove-graph-diagnostics.md)).

Prompt prose is width-neutral: shipped prompt files use the `{{HASH_LEN}}` placeholder, resolved from the baked width, so a 3-char and a 4-char build each expose their own width through every prompt and guidance surface.

Anchors are drawn from the full base62 space at both widths: no spelling subset and no all-digit sub-cube is reserved, so `USABLE_HASH_SPACE = HASH_SPACE = 62^N` — all 238,328 three-character spellings and all 14,776,336 four-character spellings are allocatable ([ADR-0036](docs/adr/0036-bare-only-served-rows-and-remove-graph-diagnostics.md)). The default is 3; build with `PI_BETTER_EDIT_ANCHOR_WIDTH=4` to ship the 4-char artifact.

### Served rows are bare

Every served row is `HASH│content`. The anchor is the build-width base62 characters immediately left of `│` (U+2502) and the row carries nothing before it — no line number, no prefix. A folded page renders `HASH│opening line` for a single-line item and `HASH1..HASH2│opening line` for a multi-line one, and its gap rows are `HASH1..HASH2│… (N lines) …`. A `verbatim` page is the file's plain text with no prefix at all.

There is no row-gutter setting: no `rowGutter` key, no `PI_BETTER_EDIT_ROW_GUTTER` variable, no arrow/native/bare modes. A row recorded by an older release still parses — a leading `12→` or `12: ` prefix is tolerated on the way in (`ROW_GUTTER_PREFIX` / `stripLineGutter` in `src/hashline/gutter.ts`) — but nothing renders one ([ADR-0036](docs/adr/0036-bare-only-served-rows-and-remove-graph-diagnostics.md)).

Under `outputFormat: "native"` no rows are served at all: `read` returns the host's native line-numbered page, `rg` returns unanchored `Line N: content` text, the shell/grep views pass raw output through, and `writeAutoRead` appends a native page instead of `HASH│content` rows ([ADR-0037](docs/adr/0037-output-format-native.md)).

## Install

From npm (recommended):

```sh
dsh plugin add dsh-hashline-edit
dsh plugin --profile web add dsh-hashline-edit
```

From GitHub (latest source, no npm latency):

```sh
dsh plugin add github:DreamsTOF/dsh-hashline-edit
dsh plugin --profile web add github:DreamsTOF/dsh-hashline-edit
```

Or build from a local checkout first: the dsh loader reads the package through `exports`/`main`, and `lib/` is gitignored — npm/GitHub installs ship a prebuilt `lib/`.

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
dsh plugin add ./dsh-hashline-edit-0.9.2.tgz
```

The bundle ships `lib/index.js` plus `lib/types/**`; `prompts/` must sit next to `lib/` in the installed package (it is in `files`). Prompt prose is read from `prompts/*.md` when the plugin loads, so editing those files and loading the rebuilt plugin changes what the model reads — there is no separate override file.

## The anchored model

A served read looks like this (`│` is U+2502, the separator; the anchor is the whole prefix, so there is no line number):

```text
ve7│function calculateTotal(items: CartItem[]): number {
szJ│  let total = 0;
kQm│  for (const item of items) {
m2z│    total += item.price;
d2x│  }
p9r│  return total;
a1b│}
```

Copy only the build-width characters immediately left of `│` (3 by default; 4 in a 4-char build) — that token is the row's entire prefix, so there is no line number to strip. `edit` passes them as `anchor_from`, plus `anchor_to` only when the range spans more than one line; `apply_patch` writes them as `@@<anchor>` for one row or `@@<from>-<to>` for a span. Both forms target an inclusive served range; a successful call returns a diff whose modified and context rows carry fresh anchors:

```text
- szJ│  let total = 0;
- kQm│  for (const item of items) {
- m2z│    total += item.price;
+w4k│  let total = items.reduce((sum, item) => sum + item.price, 0);
 d2x│  }
```

Served anchors are leased per session and per file. A stale, unknown, retired or foreign anchor is refused with a `[MODEL] [E_*]` message; range refusals return the current rows as a fresh read (`Current range (fresh read):`) so the model can retry from the rejection alone. An ordinary refusal writes nothing; a foreign-source cut is ordered and repair-backed rather than filesystem-atomic across a crash.

## Tools

### Windows x64 MSYS2 runtime

Starting in 0.13.0, npm installs a small plugin package. On Windows x64,
`postinstall` downloads the [pinned MSYS2 archive](https://github.com/DreamsTOF/dsh-msys2-runtime/releases)
only if needed. The archive length and SHA-256 must match the installed
`vendor/compact-batching/vendor/msys2/manifest.json`. Existing unpacked trees and
`DSH_MSYS2_ROOT` are reused. Other platforms skip this download.

If install scripts are skipped or the network is unavailable, the first
`msys_bash` call retries provisioning. Package managers that require script
approval may prompt for this package. No profile or approval settings are changed.
Set `HTTPS_PROXY` for installation if needed. Runtime downloads also respect
the live Bash proxy. For offline installation, place the verified archive at
`<DSH_HOME>/dsh-compact-batching/msys2/<sha256>.tar.gz` (default home
`~/.dsh`). The prepared tree remains at the same location without the
`.tar.gz` suffix. Commands never fall back to an unverified system Bash.

### Live switches and profiles

`read`, `applyPatch`, `edit`, `rg`, `writeAutoRead` and `tools` are six live boolean switches, `rgPath` and `bashProxy` are string keys and `outputFormat` is a two-value selector — ten volatile configuration keys in all. Every one of them is volatile: saving it writes the running reference and emits one instance-local `loader/volatile-update`, and the plugin re-mounts every live agent with the new switches — no rebuild, no reload, no restart. Every tool registers on its own agent's scope and nowhere else; the root scope registers no tool and mirrors no schema, and guidance is the only thing rebuilt there. That is deliberate: DSH 0.3 does not re-run `apply` for a volatile-only change, so a root-layer tool definition would survive the save and be inherited by the agents — the symptom was a panel switch that saved and still left the tool visible ([ADR-0036](docs/adr/0036-bare-only-served-rows-and-remove-graph-diagnostics.md)). `read` shadows the built-in read and enables the shell/grep views; `applyPatch` registers the `apply_patch` tool; `edit` registers the anchored range `edit` tool; `rg` registers an `rg` tool that runs the system `rg` and hides the host's built-in `grep` (and its brief) ([rg](#rg)); `writeAutoRead` appends the written file's page to the built-in `write` result so the next `edit` needs no `read` — off by default, so a write returns the native one-line success; `tools` mounts the vendored `glob`/`glob_result`/`msys_bash` bundle; `msysAdapter` (default on) enables that shell's command adapter — command-aware POSIX→Windows path conversion for Windows-native tools, `timeoutMs` plus `timeout`/`timeout_ms` aliases, `/tmp`-aware workdir resolution, UTF-8/GBK/UTF-16 output decoding over raw pipe collection, child-only PATH curation, missing-command shims, and rewriting `powershell`/`powershell.exe` to `pwsh` (PowerShell 7) when the child PATH resolves it ([ADR-0038](docs/adr/0038-msys-bash-command-adapter.md)); `bashProxy` is the proxy URL exported into every bundled `msys_bash` command (default `http://127.0.0.1:7897`; `""` leaves the inherited proxy environment alone); and `outputFormat` selects `anchored` (default) or `native` for every anchor-producing surface.

| Key | Default | On card | Effect |
| --- | --- | --- | --- |
| `read` | `true` | switch | Register the `read` tool and its shell/grep views. In `anchored` it serves bare `HASH│content` rows; in `native` it returns the host's native line-numbered page and serves no anchors. |
| `applyPatch` | `true` | switch | Register the `apply_patch` tool. |
| `edit` | `false` | switch | Register the anchored range `edit` tool. |
| `rg` | `true` | switch | Register the `rg` tool over the system `rg` and hide the host's built-in `grep` tool and its brief. In `anchored` the read switch's grep view serves its matches through the tool's own value — each match gains its `hash` anchor and the rendered page is `HASH│content`, on a direct call and inside `run_code` alike; in `native` the matches stay unanchored line-numbered text and the shell/grep views pass through. |
| `writeAutoRead` | `false` | switch | Append the written file's page to the built-in `write` result. Off: the write returns the native one-line success and injects nothing. The served hash-echo refusal guard runs either way. In `anchored` the page is `HASH│content` under `--- Auto-read (hashline anchors) ---` and leases those rows; in `native` it is the native-format page under `--- Auto-read (native format) ---` and leases nothing. |
| `outputFormat` | `"anchored"` | selector | `"anchored"` \| `"native"`: how every anchor-producing surface renders. `anchored` serves bare `HASH│content` rows and leases them; `native` serves no anchors at all (`read` native page, `rg` unanchored line-numbered text, shell/grep pass-through, `writeAutoRead` native page). `edit` and `apply_patch` themselves are unchanged. |
| `tools` | `true` | row config | Mount the vendored `glob`/`glob_result`/`msys_bash` tool bundle and its program-output denoise layer (Windows x64 only; the mount is skipped in a composition without a real host root). |
| `bashProxy` | `"http://127.0.0.1:7897"` | row config | Proxy URL exported into every bundled `msys_bash` command: `http_proxy`/`https_proxy`/`all_proxy` in both casings, a `no_proxy` merged with the loopback entries, and `NODE_USE_ENV_PROXY=1`, so curl/git/npm/node/python use the proxy without the agent being told about it. A scheme-less `host:port` gains `http://`; `""` leaves the inherited proxy environment untouched; a non-http(s) value is ignored with one warning. |
| `msysAdapter` | `true` | row config | Enable the `msys_bash` command adapter: command-aware POSIX→Windows path conversion for Windows-native tools (MSYS tools, inline code, patterns, dynamic words and parse failures stay untouched), `timeoutMs` plus `timeout`/`timeout_ms` aliases and `/tmp`/`/home`/`/cygdrive`/`~/`-aware workdir resolution, UTF-8/GBK/UTF-16 output decoding over raw pipe collection, child-only PATH curation and shims (`python3`, `unzip`, `diff`, `cmp`, `xxd`, `make`), rewriting `powershell`/`powershell.exe` to `pwsh` (PowerShell 7) when the child PATH resolves it, and model hints. Off restores legacy path handling and output collection. |
| `rgPath` | `""` | row config | Pin an `rg` executable outside `PATH`; empty uses the first runnable `rg` on `PATH`. |

The two mutation switches decide which write tools this bundle registers: neither, `apply_patch`, `edit`, or both. In every profile the native editors stay hidden and the host's built-in `write` stays visible. Each snippet below is the `config` block of the `dsh-hashline-edit` row:

```yaml
# apply_patch only (the shipped default)
config: { read: true, applyPatch: true, edit: false }

# both mutation tools
config: { read: true, applyPatch: true, edit: true }

# edit only
config: { read: true, applyPatch: false, edit: true }
```

The Plugins-page card exposes the five tool switches (`read`, `applyPatch`, `edit`, `rg`, `writeAutoRead`) plus a separate Output format group with a two-segment selector — English labels ``Anchored (`HASH│content`)`` / `Native (no anchors)`, Chinese labels ``带锚点（`HASH│content`）`` / ``原生格式（无锚点）``; `rgPath`, `tools`, `bashProxy` and `msysAdapter` are edited in the row's config block, not on the card. Those ten keys are the whole configuration surface. The retired `codegraph`, `codegraphPath` and `diagnostics` keys are gone from the schema, so a profile override that still names them is refused rather than silently ignored ([ADR-0036](docs/adr/0036-bare-only-served-rows-and-remove-graph-diagnostics.md)); `outputFormat` is documented in [ADR-0037](docs/adr/0037-output-format-native.md).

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
  mode?: "served" | "verbatim" | "folded", // default "served"
  foldDepth?: number,           // 1-3, default 1; only with mode: "folded"
})
```

- **Output format (`outputFormat`).** Under `anchored` (the default) the modes below render as described. Under `native` every anchor-producing surface stops producing anchors: a `served` (default) read returns the host's native line-numbered page instead of `HASH│content` rows, and the rows cannot be targeted by `edit` anchors or `apply_patch` identity hunks — edit by text (`old_string`/`new_string` or a fragment hunk). The mutation tools themselves are unchanged, including their anchored post-patch diffs; their model-facing descriptions and guidelines switch to plain-text variants in native mode ([ADR-0037](docs/adr/0037-output-format-native.md)).
- **Native read page.** The `served` page is the host read's own format: `<path>…</path>`, `<type>file</type>` and `<content>` around `N: content` lines, followed by the native footer — `(End of file - total N lines)`, `(Showing lines A-B of N. Use offset=…)` or `(Output capped. Showing lines A-B. Use offset=…)`. A page shows at most 2000 lines, truncates each line at 2000 characters (`... (line truncated to 2000 chars)`) and caps the numbered lines at 50 KB. The payload is unchanged (`path`, `offset`, `limit`, `windows`; `around_anchor` windows resolve against anchors already served in this session, and an unresolvable window is omitted with a warning prepended before the page — when every window is omitted, only the warnings are returned). No lease, served state, snapshot or read expansion is recorded, but `fs/observed` is still published so the built-in `write` guard sees the read; `page` metadata and the `presentation` read card are still returned. `windows` renders one native page per requested window under one shared 2000-line / 50 KB budget: a window past that budget renders `[Read budget exhausted; this window is not shown. Re-read it on its own.]` instead of lines, and a multi-window page carries no `page.shownRange` / `nextOffset`. `mode: "verbatim"` stays plain text with no envelope, no line numbers and the same 2000-line / 50 KB page caps (its anchored behavior, including expansion, is unchanged); `mode: "folded"` requires anchors, so it falls back to the whole-file native page behind one note line and carries no `page` metadata. The plugin's UTF-8-only admission, BOM stripping and CRLF→LF normalization still apply, so a non-UTF-8 file is still refused (`E_UNSUPPORTED_FILE`) and the page is normalized text, not a byte-for-byte copy of the host read.
- **Served mode** (`anchored`) returns one row per line — `HASH│content`, with no line number — and records every shown row as a lease for this session. A windowed read also includes a `[Lines A-B of N total]` page header. Every row shown is usable by one subsequent `apply_patch` or `edit`, even when the windows are far apart.
- **Verbatim mode** returns the same page as plain text with no anchors and serves nothing; an `apply_patch` identity hunk or an `edit` item cannot target those lines.
- **Folded mode** is the whole-file structural skeleton (`mode: "folded"`): one row per syntax item in file order, the item's opening line verbatim, and the item's first and last anchors — `HASH│opening line` for a single-line item, `HASH1..HASH2│opening line` for a multi-line one. An item is the language's decorated scope (wrapper plus leading doc comment), so a whole-item replacement owns the docs too. Lines no retained item covers collapse into ONE gap row per contiguous run, `HASH1..HASH2│… (N lines) …`: the edges are served, the interior is not. `foldDepth` (1–3, default 1) sets the fold depth; it is refused unless `mode: "folded"`, and `offset`/`limit`/`windows` are refused with folded (`E_BAD_PAYLOAD`). The page header is `[Folded view, N items, M lines elided: file (X lines total)]`. Folded is fail-open: no grammar, a cold grammar, a parse failure or an empty file fall back to the ordinary served page with one note row naming the reason — never a guessed anchor ([ADR-0029](docs/adr/0029-folded-read-mode-and-range-rows.md)). In `native` output format a folded request falls back to the whole-file native page behind `[Folded view unavailable: the output format is native (no anchors). Showing the native read page instead.]`, because the skeleton's rows are anchors ([ADR-0037](docs/adr/0037-output-format-native.md)).
- A small requested window — up to 61 lines after folding — may widen to its enclosing function, method, class, section or paragraph; a `[widened …]` note names the block that was served. Expansion applies in both modes. Languages: TypeScript/TSX, Python, Go, Rust, Java and Vue through pinned tree-sitter wasm grammars (all seven ship inside the package under `grammars/` and are verified against a committed SHA-256; the lazy download only covers a manifest entry with no shipped asset), plus Bash through the existing `unbash` parser (no wasm). Vue widens a top-level `template`/`script`/`style` block without parsing embedded JS/TS. SQL is not supported: real migrations largely fail to parse and `.tql` is a Java template, not SQL (see [`docs/spec/sql-vue-feasibility-gate.md`](docs/spec/sql-vue-feasibility-gate.md)).
- `offset`/`limit` and `windows` are page requests, not anchors: only `anchored` served output grants a mutation lease, and `folded` is whole-file, so it accepts none of the three.

### `apply_patch`

One of the two write tools: the precise, batch patch-document surface. It shares
the served anchors, lease store and mutation queue with `edit`; the host's built-in `write` stays
available for whole-file rewrites. One call carries one Codex patch document and commits the whole
batch as one correlated transaction (pre-mirror, undo rows, deterministic member order, all-or-nothing
rollback, then per-file store commits).

```text
*** Begin Patch
*** Update File: src/config.ts
@@
-  retries: 3,
+  retries: 5,
*** Add File: src/new.ts
+export const x = 1;
*** End Patch
```

Addressing works in two modes, and one patch may mix them:

- **Fragment hunks** use the official Codex syntax. `@@` starts the search window at the file start;
  `@@ <one context line>` moves the window after that line's unique match. Body lines are
  ` ` (context), `-` (remove) and `+` (add). Matching is byte-exact and must be unique: zero or
  multiple matches reject the whole call and serve the candidate rows back.
- **Identity hunks** use the `@@<a>` / `@@<a>-<b>` extension: two inclusive anchors of this build's
  width (3 or 4 chars) from rows this session served. The body is `+` lines only; an empty body deletes the span. A stale, unknown
  or foreign anchor is rejected with the file's current rows served.
- **Reference hunks** `*** Copy From: <path> <a>-<b>` / `*** Cut From: <path> <a>-<b>` take the
  bytes of another served span; a cut also retires the source span in the same transaction.
- **Lifecycle** `*** Add File:`, `*** Delete File:` and `*** Move to:` join text edits in the same
  transaction and the same undo record. `*** End of File` pins a hunk to the file tail.

`@@` followed by a space is Codex's context mode; `@@` immediately followed by `HASH_LEN` anchor
characters is identity mode. Any rejection leaves every file byte-identical and reports every
independent problem with its patch line number and `[E_*]` code. Success returns a file-level summary
(A/M/R/D) followed by fresh `HASH│content` anchors for every changed line, so the next call can chain
without a `read`. To replace a whole file, use one `*** Update File:` identity hunk spanning every served line.

In `outputFormat: "native"` the description and guidelines switch to plain-text fragment hunks as the primary path (identity and reference hunks remain available only for anchors this session already holds, for example from a mutation result or a rejection that returned rows); the payload and transaction are unchanged ([ADR-0037](docs/adr/0037-output-format-native.md)).

### `edit`

The anchored range writer. One call targets one file and carries one ordered `edits` array, so N changes in that file are N items in the same call.

```json
{
  "file": "src/config.ts",
  "edits": [
    { "anchor_from": "szJ", "text": "  retries: 5," },
    {
      "anchor_from": "d2x",
      "text_ref": { "anchor_from": "a1b", "anchor_to": "a1b", "file": "src/defaults.ts", "mode": "copy" }
    }
  ]
}
```

Each item names one inclusive bare anchor, `anchor_from`, and exactly one payload: `text` is the replacement content (`""` deletes the range), or `text_ref` is a served span read in `copy` or `cut` mode. A multi-line range adds the optional second anchor `anchor_to` (the last line, inclusive), so a single-line edit omits it and the target is the one line `anchor_from` names — spelling `anchor_from === anchor_to` still validates. A `text_ref` span always names both bounds. Optional `at` is `in-place` by default; `before` / `after` insert at the boundary and require a single-line target. A `text_ref.file` may name another served file as the copy/cut source, and `cut` also retires those source lines; the call's own target remains one file. The retired item-level `file` field is not part of the payload — an old multi-file item shape is refused with `[E_BAD_PAYLOAD]`, and a different target file is a different call. The call commits as one transaction and writes one undo record for recovery; undo is not exposed as a model tool. A pure insertion can instead carry its own payload slot: `after` places the given lines immediately below the single line `anchor_from` names and `before` places them above, without restating the anchor line (`at` + `text` is the older spelling of the same insertion).

- **`indent: "auto"`** (default `as-is`) re-bases the payload's indentation: the common leading-whitespace prefix of `text` is stripped and the leading whitespace of the `anchor_from` line is applied instead, with blank lines untouched. It is refused together with `text_ref` or a deletion (`text: ""`), and the applied change is reported in the call's notes channel ([ADR-0030](docs/adr/0030-edit-auto-indent.md)).
- **`expand: "item"`** replaces the whole innermost enclosing syntax item — leading doc comment and attributes through the matching closing brace — instead of only the named rows. It names only `anchor_from` (an `anchor_to` is refused) and must be the only item in the call; an unsupported file or grammar refuses with `[E_EXPAND_UNAVAILABLE]` and writes nothing. Normal undo, diff and served rows still apply ([ADR-0031](docs/adr/0031-edit-expand-to-item.md)).
- **String replacement** (`{ old_string, new_string }`) is an alternative to anchors when anchors are unavailable or awkward: the item replaces the exact, unique occurrence of `old_string` with `new_string` character-for-character (a match inside one line is supported). `old_string` must occur exactly once — zero or multiple matches refuse with `[E_UNIQUE_MATCH]` and write nothing. A call may mix anchor items and string items; items apply in order, each to the result of the previous.
- **Native output format:** the description and guidelines switch to plain-text `old_string`/`new_string` as the primary path (and the item-level help says so); anchored items stay available only for anchors this session already holds. The payload and behavior are unchanged ([ADR-0037](docs/adr/0037-output-format-native.md)).

### `rg`

File-content search executed by the system `rg`, replacing the host's built-in `grep` (which spawns the ripgrep binary vendored in `@vscode/ripgrep` with one fixed argv). It is registered as `rg` — not `grep` — so no call can be confused with the built-in tool or with a shell command of the same name; while the switch is on, the native `grep` and its `tool:grep` brief are hidden through the native-hide lane, and this tool ships its own brief, `prompts/rg-guidelines.md`, in the native `TOOL_GREP` prompt slot ([ADR-0033](docs/adr/0033-system-rg-grep-tool.md)). Under `outputFormat: "native"` it still runs the system `rg` but returns unanchored line-numbered text and serves no anchors ([ADR-0037](docs/adr/0037-output-format-native.md)).

| Parameter | Type | Effect |
| --- | --- | --- |
| `pattern` | required `string` | ripgrep regular expression, or literal text with `fixedStrings`. |
| `path` | `string` | File or directory to search; defaults to the session working directory. |
| `include` | `string` | One positive glob filter (e.g. `*.ts`, `*.{js,jsx}`); no lists, no negation. |
| `ignoreCase` | `boolean` | `-i`; absent keeps ripgrep's smart case. |
| `fixedStrings` | `boolean` | `-F`: literal text, not a regex. |
| `wordMatch` | `boolean` | `-w`: whole words only. |
| `hidden` | `boolean` | `--hidden`: also search hidden files and directories. |
| `noIgnore` | `boolean` | `--no-ignore`: ignore `.gitignore`/`.ignore` rules. |

```text
rg({ pattern: "run_code", include: "*.ts", ignoreCase: true })
```

- **System `rg`, no shell.** One process, a plain argv vector (`rg --json --regexp=… --glob=… -- <path>`), both streams captured, a 30 s budget and an 8 MB capture ceiling. The user's own ripgrep runs, so `RIPGREP_CONFIG_PATH`, the installed version and the ignore rules are the ones they configured; `rgPath` pins an executable outside `PATH`.
- **Anchored rows through the read switch (`anchored` format).** The canonical value keeps the native grep's `{ matches: [{ path, lineNumber, line }] }` shape, so the unchanged grep view re-reads every matched line from disk, serves it as `HASH│content` and leases it; the served anchors are then written onto that value — each match gains its `hash` — and the tool's renderer turns them into the shared search page. That value channel is also the only one a nested `run_code` caller receives, so the anchors work there too. Over 250 matches or over the inline token budget the view passes the result through and the rendered text reports `Found N of M matches` instead.
- **Native format (`native`).** The renderer ignores any `hash` on a match and always emits the line-numbered text — `Found N matches` (or `No matches found`), then each file's `path` followed by `Line N: content` rows, capped at 250 matches and a 2000-byte line preview (`Found N of M matches` over the cap). The canonical value keeps the `{ matches: [{ path, lineNumber, line }] }` shape without anchors, the shell/grep view passes the result through untouched, and a nested `run_code` caller receives unanchored matches. The tool's description and `prompts/rg-guidelines-native.md` replace their anchored counterparts.
- **Expected failures are text results, not tool errors.** No `rg` on `PATH`, a pattern ripgrep rejects, an unreadable target, the deadline and a capture overflow all return a normal successful result carrying guidance; only an empty `pattern` or a malformed `include` is a hard argument error.

### Shell and grep views

The plugin installs a `tools/post-execute` listener for the host's `pwsh`, `bash` and `grep` tools. When the command is a whitelisted read-only file view, the captured stdout is replaced with the aligned file's `HASH│content` rows, and those rows are served (leased) exactly like a read — a following `apply_patch` or `edit` can use them with no re-read. A `grep`-shaped result whose matches are proven against disk is served the same way (see the table below). The `rg` tool is the `grep`-shaped result that reaches this listener unless the `grep` switch is off: its value declares the anchor on every match, so the served anchors are projected there rather than onto its content, which is what makes a nested `run_code` call served as well. Under `outputFormat: "native"` the listener is a pass-through: every `pwsh`, `bash` and `grep` result is returned untouched — no rewrite, no anchor injection, no lease, no `fs/observed` publication and no `shell_view` metric. The table below describes the `anchored` format.

| Command shape | Served as (`anchored`) |
| --- | --- |
| `Get-Content <file>`, `type <file>`, `cat <file>` | the file's lines |
| `Get-Content <file> \| Select-Object -First\|-Last\|-Skip <N>` | the bounded slice |
| `Get-Content <file> \| Select-Object -Skip N -First M` (either order) | disk lines N+1 through N+M |
| `Select-String <pattern> <file>` | the matched lines, in file order |
| `rg <pattern> <file>` (explicit single file; matching-only switches such as `-i`, `-F`, `-w`, `-S`, `-n`) | the matched lines, in file order |
| `grep -n <pattern> <file>` | the matched lines, in file order |
| `grep <pattern> <file>` | the matched lines, aligned by content (refused when a duplicate makes the position ambiguous) |
| `head [-n N|-N] <file>`, `tail [-n N|-N] <file>` | the bounded head or tail slice |
| `rg` (this plugin's system-`rg` tool) | each match's anchor on the canonical value, rendered as the grouped `HASH│content` page |

In the `anchored` format, the grep view applies the host's spill policy: at most 250 matches and at most 12,500 inline tokens (the host estimate `ceil(chars / 4) + 4`). A result over either cap, a failed call, a forged or stale match line, or non-ascending coordinates passes through byte-for-byte with no lease. In `native` the view never runs, so nothing is served or capped by it.

In `anchored`, a nested (`run_code`) dispatch never receives model-facing content, so it is served only through the value — this plugin's `rg`, whose matches carry `hash`. Two host-owned values cannot gain an anchor field (`additionalProperties: false`): the native `grep` tool's matches and the built-in `write` tool's auto-read reach a nested caller unanchored, while both stay anchored on their model-facing result. Inside `run_code`, use `rg` (the default replacement) when anchors are needed, and `read` after a built-in `write`. In `native`, no surface produces anchors: `rg` matches carry no `hash`, the shell/grep views pass through, and `writeAutoRead` appends the native page; switch `outputFormat` to `anchored` when anchors are needed.

In `anchored`, alignment is strict: stdout lines are mapped to 1-based disk line numbers with a monotonic, unique match (search output's own line numbers are used as hints). Every served view is prefixed with the shared `[Bash view: <file> (lines a-b of N total)]` page header, so the positions the raw output used to name are not lost. Anything the view cannot prove — an unknown pipeline, a statement separator (`;`), a variable path (`$f`), a wildcard, formatted output, a truncated capture, a failed command — passes through byte-for-byte. The hook never guesses and never serves the wrong occurrence of a duplicated line. In `native` the hook never aligns, rewrites or serves anything.
## Encoding: UTF-8 only

The dsh host reads and writes UTF-8. Read admission is one rule with one exemption:

1. a leading UTF-8 BOM (`EF BB BF`) is stripped, so it never reaches an anchor;
2. the remaining bytes must be strict UTF-8.

A file that is not valid UTF-8 is refused with `[E_UNSUPPORTED_FILE]` naming the file path and telling the model to ask the user how to handle it — for example a GBK-encoded source file or a BOM-less UTF-16LE file. The host does not guess a code page, offers no reopen-with-encoding parameter, keeps no encoding/BOM memo, and does not re-encode on save. UTF-16/UTF-32 BOMs are still recognized by kind detection: they are named in the refusal (e.g. `UTF-16LE encoded text`) instead of being decoded. Convert a non-UTF-8 file with an external tool before editing it here.

The `native` output format renders from the same normalized text: a non-UTF-8 file is still refused, a leading BOM is stripped and CRLF becomes LF before the native page is rendered.

`apply_patch` and `edit` speak the same contract: they write UTF-8, and every file this plugin serves is UTF-8. The built-in `write` integration keeps the same contract for a profile that deliberately keeps `write` visible.
## Sandbox behavior

`apply_patch` and `edit` carry the host's optional escalation fields `sandbox_permissions` and `justification` only when a confining filesystem backend is mounted. `dsh/sandbox.ts` mirrors the built-in `@deepseek-ai/dsh-tool-fs` controller: it validates the field pairing, repeats the standing mode without approval, and resolves a strictly wider mode through the host's approval channel before touching the filesystem. A provider `FS_SANDBOX_DENIED` error is mapped to the standard model-facing denial marker plus escalation hint; other errors pass through unchanged.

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

The build enforces its own packaging contract: host packages stay external, the bundle must not reference pi (there is no pi host integration), and no bare import outside the allowlist can slip in. See [`dsh/README.md`](dsh/README.md#build-and-packaging).

## Error and warning codes

Every refusal carries a bracketed code; `src/domain-errors.ts` is the source of truth. `E_*` are refusals (nothing is written), `W_*` are warnings carried beside an accepted result.

| Code | Meaning |
| --- | --- |
| `[E_ACCESS]` | The filesystem denied access to the target path. |
| `[E_BAD_PAYLOAD]` | Malformed or unknown tool payload; nothing is written. |
| `[E_BATCH_ABORT]` | A batch item failed; the whole batch was not applied. |
| `[E_EMPTY_RANGE]` | The patch would empty a non-empty file; use `write`. |
| `[E_EXPAND_UNAVAILABLE]` | The target file or grammar cannot resolve an enclosing item for `expand: "item"`; nothing is written. |
| `[E_FOREIGN_ANCHOR]` | The anchor belongs to a different file. |
| `[E_INTERNAL_INVARIANT]` | An internal invariant was violated. |
| `[E_LARGE_FILE]` | The file exceeds the served line or byte budget. |
| `[E_LOSSY_TEXT]` | The file's bytes do not round-trip through UTF-8; editing would corrupt it. |
| `[E_MALFORMED_ANCHOR]` | The anchor token cannot be parsed. |
| `[E_NOOP_LOOP]` | Repeated identical no-op edits; refused with the current range served. |
| `[E_NOT_FOUND]` | The target file does not exist or is unreachable. |
| `[E_PATCH_SYNTAX]` | The apply_patch text is not valid syntax; nothing is written. |
| `[E_STALE_ANCHOR]` | A boundary anchor no longer resolves against the file. |
| `[E_STALE_RANGE]` | The served range changed between serve and patch. |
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
| `[W_LITERAL_BYPASS]` | Literal `HASH│` bytes were written through `apply_patch` and accepted with a warning. |
| `[W_NEVER_SERVED_SHAPE]` | A never-served hint was attached to an accepted patch. |
| `[W_NOOP]` | The patch produced no content change and was accepted as a no-op. |
| `[W_NOOP_INSERT]` | An insert-shaped hunk produced no change. |
| `[W_REVERSED_ANCHORS]` | Boundaries were reversed and healed. |
| `[W_SERVED_PREFIX_MISMATCH]` | A served prefix does not match; fresh rows were served. |
| `[W_UNICODE_LITERAL]` | A Unicode literal in the payload looks like a copied anchor. |

Range-family rejections render their current-row evidence exactly once: the headline plus one `Current range (fresh read):` block. A single-line target — whether written as one anchor or as a pair with `anchor_from` equal to `anchor_to` — is listed once, and the distinct-anchor lists de-duplicate. `[E_UNKNOWN_ANCHOR]` and `[E_FOREIGN_ANCHOR]` also name each distinct anchor once.

## Current limitations

- **Mutation stays on the local `node:fs` seam.** The read path consumes a `CoreReadIo` port (local or mounted `ctx.fs`), but `writeAtomic`, the shared mutation engine and undo records remain local-only. `apply_patch` and `edit` fail closed with `E_NOT_FOUND` when the target is reachable only through `ctx.fs`. A full mutation bridge needs target-keyed store state: the host's `ctx.fs` already exposes versioned writes in `0.2.2-alpha.3`, but the snapshot/lease store still keys on absolute paths and local stat identity (M6, see [`dsh/README.md`](dsh/README.md#ctxfs-deferral-m6)).
- **UTF-8 only.** Non-UTF-8 files are refused on read and must be converted with an external tool; the plugin does not decode legacy code pages, does not re-encode on save, and keeps no encoding state.
- **Windows-only.** The branch targets Windows; POSIX-only suites are excluded in `vitest.config.windows.ts`, and that exclusion list must shrink, never grow (see [`dsh/UPSTREAM.md`](dsh/UPSTREAM.md)).

## Repository layout

| Path | Role |
| --- | --- |
| `src/` | hashline engine core derived from pi-better-edit (semantic source; upstream fixes are picked selectively, see [`dsh/UPSTREAM.md`](dsh/UPSTREAM.md)) |
| `dsh/` | DeepSeek Harness host layer — the only code that differs from upstream; map in [`dsh/README.md`](dsh/README.md) |
| `dsh/UPSTREAM.md` | upstream sync cursor, policy and Windows adaptation patches |
| `dsh/baseline/` | milestone measurement baselines (M0–M5) |
| `scripts/build-dsh.mjs` | dsh bundle builder and packaging guards |
| `tsconfig.dsh.json` | dsh build typecheck/declaration program |

## Upstream attribution

The hashline engine is [**pi-better-edit**](https://github.com/Rianico/pi-better-edit) by [Rianico](https://github.com/Rianico), used under the MIT license and synced at upstream `673964c` (`v2.16.0`; see [`dsh/UPSTREAM.md`](dsh/UPSTREAM.md)). This repository is a self-maintained fork: upstream is the semantic source of the hashline core and a place to pick bug-fix commits from, recorded in `dsh/UPSTREAM.md`; there is no commit-for-commit sync promise. The `dsh/` adapter is ours, is never merged upstream, and contains only host wiring.

## License

[MIT](LICENSE)