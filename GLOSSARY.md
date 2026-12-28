# Hashline Edit

A hash-anchored file-editing extension for DeepSeek Harness (dsh): every line of a file carries a stable 3- or 4-char hash derived from (canonical path, line content), and modifications are expressed through the enabled mutation tools — `apply_patch` for patch documents and `edit` for anchored range edits — over the same served rows, failing closed rather than relocating silently. The width is fixed per build (`PI_BETTER_EDIT_ANCHOR_WIDTH`, 3 or 4, default 3 — ADR-0020) and inlined into the bundle, with the anchor generation keyed to it. There is no pi host support.

## Language

**apply_patch**:
One of the two write tools: the patch-document surface for precise and batch text changes, while `edit` is the anchored-range surface. The host's built-in `write` stays available for whole-file rewrites. One call carries one Codex patch document (`*** Begin Patch` … `*** End Patch`) and commits all of its file operations as one correlated transaction, in one undo record. Syntax: official Codex hunks plus the `@@<a>` / `@@<a>-<b>` identity extension.
_Avoid_: the only write tool, replace tool, patch batch tool

**edit**:
The anchored-range write tool: one call targets one file and carries one ordered `edits` array, so N changes in that file are N items. Each item names `anchor_from` — the first line of the range, and the whole range when it is the only anchor named — an optional `anchor_to` closing a multi-line range, and exactly one payload: `text` (literal replacement; `""` deletes the range) or `text_ref` (a served span in `copy` or `cut` mode, whose two bounds are always required). `text_ref.file` may name another served file as the copy/cut source; a cut also retires those source rows. A different target file is a different call, and the retired item-level `file` field is not part of the payload ([ADR-0024](docs/adr/0024-optional-anchor-to-single-line-target.md)).
_Avoid_: replace, batch_edit, multi-file edit

**live switches**:
The per-agent volatile keys that select the tool surface, its rendering and the bundled shell's proxy at runtime: the booleans `read` (default on), `applyPatch` (default on), `edit` (default off), `rg` (default on), `writeAutoRead` (default off), `tools` (default on) and `msysAdapter` (default on), the string keys `rgPath` (`""`) and `bashProxy` (`http://127.0.0.1:7897`), and the two-value selector `outputFormat` (`anchored` default, or `native`). All ten are volatile: saving one rewrites the running reference, emits one instance-local `loader/volatile-update` and re-mounts every live agent's tool set without rebuilding the package. Every tool registers on its own agent's scope and nowhere else; the root scope registers no tool and mirrors no schema, so guidance is the only root-scope rebuild ([ADR-0036](docs/adr/0036-bare-only-served-rows-and-remove-graph-diagnostics.md), [ADR-0037](docs/adr/0037-output-format-native.md)). The Plugins-page card exposes the five tool switches (`read`, `applyPatch`, `edit`, `rg`, `writeAutoRead`) and the `outputFormat` selector; `rgPath`, `tools`, `bashProxy` and `msysAdapter` are edited in the row's config block.
_Avoid_: release flags, modes

**bashProxy** (bundled shell proxy overlay):
The volatile config key and environment overlay the vendored `msys_bash` shell applies to every command: `http_proxy`/`https_proxy`/`all_proxy` in both casings, a `no_proxy` merged with `localhost,127.0.0.1,::1,[::1]`, and `NODE_USE_ENV_PROXY=1`, so curl/git/npm/node/python reach the network without the agent being told about a proxy. It defaults to `http://127.0.0.1:7897`; `""` disables the overlay and leaves the inherited proxy environment untouched, a scheme-less `host:port` gains `http://`, and a non-http(s) value is ignored with one warning. The overlay is read per command, so a volatile save reaches the next `msys_bash` call without re-mounting the tool.
_Avoid_: global proxy, shell proxy setting


**msysAdapter** (msys_bash command adapter):
The volatile boolean config key (default on) that enables the `msys_bash` command adapter: command-aware POSIX→Windows path conversion for Windows-native executables only (MSYS tools, inline code, patterns, dynamic words and unparseable commands stay untouched; fail-open), `timeoutMs`/`timeout`/`timeout_ms` handling, `/tmp`/`/home`/`/usr`/`/etc`/`/var`/`/cygdrive`/`~/` workdir resolution, raw-byte pipe collection with UTF-8/GBK/UTF-16 decoding for foreground results and background job reads, child-only PATH curation with `python3`/`unzip`/`diff`/`cmp`/`xxd`/`make` shims, and model hints. Off restores legacy path handling and host-collected UTF-8 streams; the host native `pwsh` tool's visibility is owned by another plugin ([ADR-0038](docs/adr/0038-msys-bash-command-adapter.md)).
_Avoid_: bash wrapper, shell translator, path fixer

**outputFormat**:
The volatile two-value config key that selects how every anchor-producing surface renders: `anchored` (default) serves bare `HASH│content` rows and leases them; `native` serves no anchors at all — `read` returns the host's native line-numbered page, `rg` returns unanchored line-numbered text, the shell/grep views pass raw output through, and `writeAutoRead` appends a native page. It changes presentation and the model-facing prompts only: the descriptions of `read`, `rg`, `apply_patch` and `edit` (including `edit`'s item-level parameter help) and the guidelines of `read`, `rg`, `write`, `apply_patch` and `edit` switch to their `*-native.md` variants, teaching plain-text patching (`old_string`/`new_string`, fragment hunks) instead of anchors, while the mutation payloads, anchored-range syntax and the mutation engine's served hash-echo refusal are unchanged ([ADR-0037](docs/adr/0037-output-format-native.md)).
_Avoid_: output mode, row format, renderer switch

**native format**:
The `outputFormat: "native"` rendering of `read`: the host read's own page — a `<path>…</path>`, `<type>file</type>`, `<content>…</content>` envelope around `N: content` lines and a native footer (`(End of file - total N lines)`, `(Showing lines A-B of N. Use offset=…)` or `(Output capped. Showing lines A-B. Use offset=…)`). A page shows at most 2000 lines, truncates each line at 2000 characters and caps the numbered lines at 50 KB; `windows` renders one native page per window under one shared budget, and a window past that budget shows `[Read budget exhausted; this window is not shown. Re-read it on its own.]`. The plugin's strict-UTF-8 admission, BOM stripping and CRLF→LF normalization still feed it; it records no lease, served state, snapshot or read expansion, while still publishing `fs/observed`. `mode: "verbatim"` stays plain text; `mode: "folded"` requires anchors and falls back to the whole-file native page behind one note line. ([ADR-0037](docs/adr/0037-output-format-native.md))
_Avoid_: unanchored mode, raw read, plain read
**mutation profile**:
One of the three supported combinations of the two mutation switches: apply_patch only, both write tools, or edit only. With both mutation switches off, no write tool is registered and the native-hide layer is not installed; the host's `write` remains visible.
_Avoid_: build variant, tool mode

**folded view**:
A whole-file read mode (`mode: "folded"`) that serves the file's structural skeleton instead of its text: one row per syntax item in file order, the item's opening line verbatim, and its first and last anchors — `HASH│opening line` for a single-line item, `HASH1..HASH2│opening line` for a multi-line one. An item is the language's decorated scope (wrapper plus leading doc comment), so replacing a whole item owns its docs too. Contiguous lines no retained item covers collapse into ONE gap row, `HASH1..HASH2│… (N lines) …`: the edges are served, the interior is not. `foldDepth` (1–3, default 1) sets the fold depth and is refused unless `mode: "folded"`; folded is whole-file, so `offset`/`limit`/`windows` are refused, and it is fail-open — no grammar, a cold grammar, a parse failure or an empty file fall back to the served page with one note row naming the reason ([ADR-0029](docs/adr/0029-folded-read-mode-and-range-rows.md)). In `outputFormat: "native"` a folded request falls back to the whole-file native page behind `[Folded view unavailable: the output format is native (no anchors). Showing the native read page instead.]`, because the skeleton's rows are anchors ([ADR-0037](docs/adr/0037-output-format-native.md)).
_Avoid_: outline read, skeleton dump, compressed read

**auto indent** (`indent: "auto"`):
An `edit` item modifier (default `as-is`) that re-bases the replacement's indentation: the payload's common leading-whitespace prefix is stripped and the leading whitespace of the `anchor_from` line is applied instead, with blank lines untouched. It is refused together with `text_ref` or a deletion (`text: ""`), and the applied change is reported in the call's notes channel ([ADR-0030](docs/adr/0030-edit-auto-indent.md)).
_Avoid_: reformat, payload reindent, format-on-write

**expand to item** (`expand: "item"`):
An `edit` item modifier that replaces the whole innermost enclosing syntax item — leading doc comment and attributes through the matching closing brace — instead of only the named rows. The item names only `anchor_from` (an `anchor_to` is refused) and must be the only item in the call; an unsupported file or grammar refuses with `[E_EXPAND_UNAVAILABLE]` and writes nothing ([ADR-0031](docs/adr/0031-edit-expand-to-item.md)).
_Avoid_: whole-block edit, scope replace, block replace

**rg tool** (system-`rg` search):
The `rg` tool in `dsh/rg/`: file-content search executed by the `rg` on `PATH` (or the `rgPath` executable) as one spawned process with a plain argv vector, returning the host grep's `{ matches: [{ path, lineNumber, line }] }` shape so the read switch's grep view can serve every matched line as a `HASH│content` row with a lease and write that row's anchor onto its match as `hash`; the tool's renderer turns those served matches into the shared search page, and the value channel is also how a nested `run_code` caller receives the anchors. It is named `rg`, not `grep`: while the `rg` switch is on the native `grep` tool and its `tool:grep` brief are hidden through the native-hide lane, and this tool ships its own `tool:rg` brief in the native `TOOL_GREP` prompt slot. Matching switches: `ignoreCase`, `fixedStrings`, `wordMatch`, `hidden`, `noIgnore`. Expected failures — no `rg`, a rejected pattern, an unreadable target, the 30 s deadline, a capture overflow — are successful text results ([ADR-0033](docs/adr/0033-system-rg-grep-tool.md)). Under `outputFormat: "native"` the tool serves no anchors: matches carry no `hash`, the renderer always emits the line-numbered text (`Found N matches`, each file's `path` and `Line N: content` rows), the shell/grep view passes the result through, and `prompts/rg-guidelines-native.md` replaces the anchored brief ([ADR-0037](docs/adr/0037-output-format-native.md)).
_Avoid_: grep tool (that is the native one this replaces), ripgrep tool, search tool

**patch line**:
A 1-based line number in the submitted patch text. Every syntax, matching and served-anchor problem names the patch line that caused it.
_Avoid_: error line, hunk line

**fragment hunk**:
A content-addressed hunk opened by `@@` or `@@ <context line>`. Its body mixes ` ` (context), `-` (remove) and `+` (add) lines; the old-line sequence must match the file byte-for-byte in exactly one place inside the moving search window.
_Avoid_: context hunk, search hunk

**identity hunk**:
An anchor-addressed hunk opened by `@@<a>` or `@@<a>-<b>`, where both anchors (3 or 4 chars, per build) must belong to rows this session served for the same file. Its body is `+` lines only; an empty body deletes the span. Identity hunks do not content-verify the served span before commit.
_Avoid_: anchored edit, range hunk

**reference hunk**:
A hunk whose bytes come from another served span: `*** Copy From: <path> <a>-<b>` inserts the span at the hunk's destination; `*** Cut From: <path> <a>-<b>` also retires the source span in the same transaction.
_Avoid_: text_ref hunk, foreign copy

**unique match**:
The fragment-hunk admission rule: the old-line sequence and any `@@ <context line>` must each match exactly one place in the search window. Zero or multiple matches reject the whole call and serve the candidate rows back (`[E_UNIQUE_MATCH]`).
_Avoid_: best match, fuzzy match

**plan**:
The read-only IR between parse and commit: one baseline per touched file, every mutation in baseline coordinates, lifecycle action (keep/add/delete/move), Copy/Cut source material, and stats. Any validation failure produces a plan-level rejection and no disk write.
_Avoid_: edit list, changeset

**reject-and-serve**:
A rejection that returns the current `HASH│content` rows for every file named by a problem, so the model can fix the patch without a separate `read`. `[E_UNIQUE_MATCH]` additionally serves the candidate rows that made the match ambiguous.
_Avoid_: error message, retry hint

**transaction**:
One `apply_patch` call's correlated commit: validate every member first, write pre-images and undo rows, publish members in deterministic order, roll back the whole batch on failure. File lifecycle actions (add/delete/move) and text edits share the transaction and the undo record.
_Avoid_: batch write, multi-step save


**anchor**:
The base62 token immediately left of the `│` separator in a served row. It is a presentation token, not the line identity; its width is fixed per build (3 or 4 characters), and the model copies only the token — the row carries nothing before it, so there is no line number to strip. `apply_patch` writes one as `@@<anchor>`; `edit` passes one as `anchor_from`, or two as `anchor_from`/`anchor_to` for a multi-line range.
_Avoid_: hash (unqualified), line number, anchor id

**anchor generation** (`ANCHOR_GENERATION`):
The integer carried by every anchor set, cache key and store row so an anchor-shape change can never be read as a cross-shape hit: `6` at width 4, `5` at width 3, and `200 + width` for any other width (`anchorGenerationFor` in `src/hashline/hash-identity.ts`). It is a function of the build width alone — retiring the row gutter moved neither value, because both are the generations the bare anchor space already ran under, so no stored anchor was invalidated ([ADR-0020](docs/adr/0020-configurable-anchor-width-3-4.md), [ADR-0036](docs/adr/0036-bare-only-served-rows-and-remove-graph-diagnostics.md)).
_Avoid_: cache version, store version, generation bump

**served row** (bare row):
A line of tool output in the form `HASH│content`: the build-width base62 anchor immediately left of `│` (U+2502), then the line's own content, with nothing before the anchor. A folded page's rows are `HASH│opening line` for a whole item on one line and `HASH1..HASH2│opening line` for a multi-line one, and its gap rows are `HASH1..HASH2│… (N lines) …`; a `verbatim` page carries plain text and no rows at all. A served read, shell/grep view, post-patch diff or fresh-read rejection can carry served rows; only a served row's anchor is usable in the mutation tools ([ADR-0036](docs/adr/0036-bare-only-served-rows-and-remove-graph-diagnostics.md)). Under `outputFormat: "native"` no surface serves rows at all: `read` returns the native page, `rg` returns line-numbered text, the shell/grep views pass raw output through, and `writeAutoRead` appends a native page ([ADR-0037](docs/adr/0037-output-format-native.md)).
_Avoid_: read row, output line, hashed line

**line-number gutter** (retired):
Historical only: the display-only `<n>→` prefix (`12→`) or `<n>: ` that served rows carried before their anchor until [ADR-0036](docs/adr/0036-bare-only-served-rows-and-remove-graph-diagnostics.md), with `12..30→` on a folded range row. Nothing renders one today — every served row is a `bare row`, there is no `rowGutter` setting and no `PI_BETTER_EDIT_ROW_GUTTER` variable. A row recorded by an older release is still accepted on the way in: `stripLineGutter` / `ROW_GUTTER_PREFIX` in `src/hashline/gutter.ts` peel one leading `12→`, `12: `, `12..30→` or `12..30: `, so an old paste resolves to its anchor instead of failing on a line number. Tolerance only: nothing may build a row ([ADR-0034](docs/adr/0034-line-number-gutter-and-two-token-codebook.md), superseded by [ADR-0036](docs/adr/0036-bare-only-served-rows-and-remove-graph-diagnostics.md)). `outputFormat: "native"` is a different axis: it removes anchors from whole surfaces rather than prefixing rows ([ADR-0037](docs/adr/0037-output-format-native.md)).
_Avoid_: line number prefix, position prefix

**serve**:
To deliver a line's `HASH│content` row into the model's context through tool output. A default (`served`) anchored read serves the rows it shows; a post-patch diff serves its rows; an error's fresh-anchor feedback serves its rows. Under `outputFormat: "native"` no surface serves anchors: `read` returns the native page, `rg` and the shell/grep views return unanchored output, and `writeAutoRead` appends a native page ([ADR-0037](docs/adr/0037-output-format-native.md)).
_Avoid_: display, show, echo

**served state**:
The session's active record of leases in `served_leases`, binding presentation anchors to immutable `line_id`s for the snapshot served to the model: `(session_id, file_path, anchor) -> (line_id, served_snapshot_hash, retired_at)` ([ADR-0001](docs/adr/0001-content-addressed-line-identity-cas-mvcc.md)). A `native`-format read records no served state, lease or snapshot ([ADR-0037](docs/adr/0037-output-format-native.md)).
_Avoid_: expectation, last read, snapshot

**model–tool boundary**:
The separation of responsibilities: the tool owns verification of what the model submits; the model owns intent. The tool never relies on the model to supply verification data or to perform pre-patch rituals (re-reading) to keep its own checks honest, and never silently rewrites `text` to "fix" the model's intent (e.g. stripping lines that duplicate outside the range). `range = hash_bounds, replacement = text` is pure — no surprise rewrite.
_Avoid_: —

**anchor philosophy**:
The project's core contract: per-line anchors derive from the file's canonical path and the line's content (`canon`: the frozen v3 whitespace class stripped — 28 code points, [ADR-0002](docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md) — amending the legacy ASCII-only class), stable for unchanged lines and across whitespace-only formatting, and position-independent; an anchor that cannot be resolved is rejected, never fuzzy-matched or silently relocated. Byte-level detection of non-whitespace changes is unchanged — token-level edits still rotate the anchor ([ADR-0002](docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md)).

**whitespace class**:
The single frozen code-point set the canon strips from a line before hashing — `CANON_VERSION = 3`, 28 code points (C0 whitespace except U+001C–U+001F, SP, NEL, NBSP, OGHAM SPACE, U+2000–U+200A, U+2028/U+2029, U+202F, U+205F, U+3000, LRM, RLM, BOM), defined once in `src/hashline/hash-identity.ts` ([ADR-0002](docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md)). Zero-width and joiner characters (ZWSP/ZWNJ/ZWJ), SOFT HYPHEN, WORD JOINER, MONGOLIAN VOWEL SEPARATOR and the C1 controls (except NEL) are significant and survive the canon. The executable per-code-point record is `test/core/canon-v3-disposition.test.ts`; formatter churn against the class is re-measured by `scripts/canon-churn-audit.mjs`.
_Avoid_: whitespace set, trim set (use canon)

**anchor staleness**:
An anchor (one line, `anchor_from` or `anchor_to`) that no longer resolves against the current file because the line's content changed since it was served (`hash`/`canon` miss). Reported as `[E_STALE_ANCHOR]` with the current rows served; the model retries with those rows (no `read` needed).
_Avoid_: boundary staleness (use `anchor` for one line, `served range` for span)

**unknown anchor**:
An anchor this session holds no lease for in any file. Reported as `[E_UNKNOWN_ANCHOR]` with no rows and no served options — the tool cannot tell a wrong file value from wrong anchors from another session, so it states the fact and the model decides. Distinct from `anchor staleness`, which names a served anchor whose content changed.
_Avoid_: unserved anchor, missing anchor, stale anchor

**foreign anchor**:
An anchor this session holds a lease for, but for a file other than the one the patch names. Reported as `[E_FOREIGN_ANCHOR]` with no rows and no served options — the message names where the anchors were served. Distinct from `anchor staleness`, which names a served anchor whose content changed.
_Avoid_: cross-file anchor, wrong-file anchor, leaked anchor

**interior**:
The lines of a resolved range strictly between `anchor_from` and `anchor_to`.

**range**:
The resolved contiguous run of lines between `anchor_from` and `anchor_to` in the current file — the model-facing word for what a replace touches.
_Avoid_: hunk, region

**span**:
A contiguous interval of lines; the technical word used when verification compares two such intervals. The check compares the served span against the current span.
_Avoid_: hunk

**served span**:
The contiguous run of served hashes between the two boundary anchors' served positions — the served-state reconstruction of the model's view of a range.

**served range**:
The model-facing word for the `served span` — the span between `anchor_from` and `anchor_to` as the model saw it. Alias to `served span` for glossary search.
_Avoid_: range (use `served range` for verified span, `range` for current file run)

**enclosing span**:
The smallest structural block that fully contains a requested window: a function, method, class, module, heading section, or paragraph, depending on the language. Its first and last lines become the served window after expansion ([ADR-0008](docs/adr/0008-read-expansion-requested-window-and-bounds.md)).
_Avoid_: symbol range, node extent

**read expansion**:
Replacing a requested window with its enclosing span in the same call, when the span fits the size caps ([ADR-0008](docs/adr/0008-read-expansion-requested-window-and-bounds.md)). It applies in both anchored read modes (`served` and `verbatim`); a `native` format `served` read renders the requested window as the host read does, with no expansion, while `verbatim` keeps its anchored expansion behavior ([ADR-0037](docs/adr/0037-output-format-native.md)). A `verbatim` read serves the wider range without anchors or leases.
_Avoid_: widening (reserve it for a third-party mechanism being quoted), auto-read, context expansion

**requested window**:
The line range a read payload asks for: one `{ offset, limit }` window, or one `{ around_anchor, radius }` window whose range is the radius span. Overlapping or adjacent requested windows fold into one span before the expansion trigger is tested. A served window is always a superset of it.
_Avoid_: requested range (that phrase names a verification span), ask

**served window**:
The line range a read actually serves. Without expansion it equals the requested window. With expansion it equals the enclosing span. Distinct from `served range`, which is the verification span between `anchor_from` and `anchor_to`.
_Avoid_: served range (that term is the verification span), served lines

**served-range staleness**:
The condition where the `served range` (span between anchors) cannot be reconciled with served state: interior `served span` vs `current span` mismatch (`hash`/`canon`/`len`), a served interior row whose lease is retired or whose `line_id` moved off its coordinate, a boundary row the mirror never served, or a mirror row a serve truncated away while its lease still lives (issue #151). Reported as `[E_STALE_RANGE]` — retired: `[E_UNSERVED_RANGE]`, see [ADR-0004](docs/adr/0004-model-tool-boundary-and-error-protocol.md). An **unread interior** line between two leased boundaries is not staleness and does not fail closed ([ADR-0004](docs/adr/0004-model-tool-boundary-and-error-protocol.md)): it carries no identity to verify, and the boundaries plus the window-length gate already pin the span. Every `[E_STALE_RANGE]` does `reject-and-serve`: the current range is served under the exact heading `Current range (fresh read):` with no retry hint and no mandate — the rows prove served state and disk disagree, not that the same anchors are the right retry, so the model decides from them instead of retrying blind ([ADR-0004](docs/adr/0004-model-tool-boundary-and-error-protocol.md)).
_Avoid_: range staleness (use `served range` for span)

**never-served**:
A line with no entry in the served record — the model was never served that line. A user-facing diagnosis carried as `details.cause` on the rejection, never a served option (facts are the default; options are the curated exception). It fails closed only where there is no identity left to verify: a **boundary** row of a leased span (one of the two anchors the model named) reports `[E_STALE_RANGE]`; an unplaceable boundary (one bound stale, survivor live and unshifted) reports `[E_UNVERIFIED_RANGE]`; an anchor with no lease at all reports `[E_UNKNOWN_ANCHOR]` (no lease in any file) or `[E_FOREIGN_ANCHOR]` (leased for another file) — both rowless with no options. An **unread interior** row between two leased boundaries is accepted instead, because it carries no identity to verify ([ADR-0004](docs/adr/0004-model-tool-boundary-and-error-protocol.md)). `[E_STALE_ANCHOR]` names a served anchor whose identity is dead (rows served, retry with them).

**unverified range**:
The named window served when one bound of the range no longer resolves to the line identity it was served with while the surviving bound is live and unshifted. Reported as `[E_UNVERIFIED_RANGE]`: the rows of the named window are served as a fresh read under the exact heading `Current range (fresh read):`, with no retry hint and no mandate — the model decides from those rows, and the rows are leased through the normal serve seam. One bound stale covers a retired lease with a live unshifted survivor only — a boundary anchor with no served position reports `[E_UNKNOWN_ANCHOR]` or `[E_FOREIGN_ANCHOR]`. Retired: `[E_UNSERVED_RANGE]` (see [ADR-0004](docs/adr/0004-model-tool-boundary-and-error-protocol.md); interior hole → `[E_STALE_RANGE]`, boundary producer → this code); the library-seam blocked-hash boundary check that also reported `[E_STALE_ANCHOR]` is retired (#10).
_Avoid_: unverified region (the model-facing word is `range`, never `region`)

**reject-and-serve**:
The staleness policy for a range-matched rejection: reject the patch and return the current range as fresh `HASH│content` rows, which themselves count as serves. The range-family codes (`[E_STALE_RANGE]`, `[E_UNVERIFIED_RANGE]`) serve those rows under `Current range (fresh read):` with no retry hint and no mandate — the model decides from them instead of retrying blind; `[E_STALE_ANCHOR]` keeps the `Current range:` retry hint, because there the rows themselves are the retry. A rejection whose range cannot be identified carries no rows (see `target-lost rejection`).
_Avoid_: reject-then-reread (the retry must not require a read)

**target-lost rejection**:
A rejection whose range cannot be identified, so its payload carries no rows and recovery is a re-read. Reported as `[E_TARGET_LOST]` for a retired leased identity with no live unshifted bound (deleted target, shifted neighbour, re-added text elsewhere, collapsed window). Disjoint from the row-carrying codes by payload shape: `[E_STALE_RANGE]` and `[E_UNVERIFIED_RANGE]` always render rows, `[E_STALE_ANCHOR]` renders rows when the window is identifiable (the missing-previous-hashes producer in `src/mutation-engine/pipeline.ts:368-373` carries the headline only), `[E_TARGET_LOST]` never does.
_Avoid_: context serve (no such operation exists)

**drift**:
The divergence between the served state and the current file: lines the model was shown whose content has changed on disk since they were served. Detected by comparing served hashes against current hashes.
_Avoid_: modification, external change (the tool cannot know the source)

**drift notice**:
The informational section appended to a replace result (applied or noop, not undo) when drift lies in served territory outside the replacement range: the current content of the drifted lines, capped, with rows counting as serves. Fires once per drift episode — already-reported drift shrinks to a one-line pointer until a read re-serves the lines. Classified as a user-facing signal (details only, not model content).
_Avoid_: warning (the operation succeeded; it is information, not a warning)

**model-facing signal**:
A model-visible signal the tool must include in `content` for correctness (e.g. `anchor staleness`, `served-range staleness`, `E_STALE_*`/`E_UNVERIFIED_RANGE`, `E_SUSPICIOUS_TEXT`). The model needs it to retry correctly.

**user-facing signal**:
A model-visible signal informative for the human only, emitted in `details`/`warnings` and rendered collapsed in TUI (e.g. drift notice). Not in model content.

**line identity**:
A line's stable identity across the file's materialized versions: the immutable `line_id` allocated for its content, plus its ancestry in `line_lineage`. Identity follows content, not coordinate — an exterior insert or delete shifts line numbers without changing `line_id`, which is exactly what lets an edit rebase silently ([ADR-0001](docs/adr/0001-content-addressed-line-identity-cas-mvcc.md)). Distinct from the short `anchor`, which is a presentation token the model copies out of a served row. Supersedes heuristic healing and legacy position-dependent concurrency (`strictPos` and `pos-free` modes).
_Avoid_: anchor identity, hash identity, epoch, strict pos, pos-free, orphaned serve, orphaning re-serve

**dynamic rebase**:
The transparent realignment of a patch's target anchors to current file coordinates when external modifications have shifted preceding lines, resolved by looking up leased `line_id`s in `line_lineage` ([ADR-0001](docs/adr/0001-content-addressed-line-identity-cas-mvcc.md)).
_Avoid_: fuzzy rebase, coordinate shift

**patience pairing** (`pairSnapshots`):
The four-phase diff alignment algorithm (pins → minimal-Δ LIS backbone → zip → unique-embedding LCS leaf) mapping line lineage between successive file snapshots ([ADR-0001](docs/adr/0001-content-addressed-line-identity-cas-mvcc.md)).
_Avoid_: heuristic pairing, diff guessing

**lease** (served lease):
The `served_leases` row that binds a served anchor to the immutable `line_id` it denotes for the snapshot actually served: `(session_id, file_path, anchor) -> line_id, served_snapshot_hash, retired_at`. `serve` is the only operation that may create one, and it upserts atomically — re-serving an anchor replaces the row (fresh `line_id`, `retired_at = NULL`) instead of failing closed or leaving a stale slot. An edit resolves its lease strictly read-only.
_Avoid_: reservation, lock, epoch

**retirement** (`retired_at`):
Marking a lease terminal: after a snapshot commits, every `served_leases` row whose `line_id` is absent from that snapshot's `line_lineage` gets `retired_at` set. A retired identity is gone until a re-read grants a fresh lease, so a stale anchor rejects `[E_TARGET_LOST]` (no live unshifted survivor) or `[E_UNVERIFIED_RANGE]` (survivor live and unshifted: a fresh read to decide from) instead of silently rebinding. An interior row whose lease is terminal rejects `[E_STALE_RANGE]` with `details.cause: "retirement"` (the leased-span gate), the same diagnosis the boundary rule reports.
_Avoid_: the `blocked hashes` term below (the hash-allocation guard, not a lease state)

**lineage** (`line_lineage`):
The per-snapshot table `line_lineage(snapshot_id, line_number) -> (line_id, canon_hash, anchor)`, written inside `BEGIN IMMEDIATE` for every materialized version held in `file_snapshots`. It is the sole coordinate authority: an edit looks its leased `line_id` up here and either rebases to the new coordinate or fails closed. A batch's commit writes it directly from the in-memory working buffer — surviving lines keep the `line_id` they already carry and only lines the batch created take fresh ids from `line_id_counters` — so re-pairing `S_latest` against the new content (`pairSnapshots`) stays a read-path mechanism, used where there is content to align and no working buffer to consult.
_Avoid_: epoch snapshot, served hash map

**reference read**:
A read that serves no hashes and records no served state — the model consumes the content rather than editing it. `read` with `mode: "verbatim"` is the reference read: its defining property is that served rows carry no anchors, not a promise that the served window equals the requested window. Expansion applies unchanged, so a small window may widen to its enclosing block with the same note, and no lease is recorded for any row. It loads skill content (SKILL.md or any file in its directory), config values, and docs. It is not subject to the served path's admission ceiling (`SERVED_MAX_LINES = 200_000` in `src/constants.ts:23`), so a file too large to anchor is still readable verbatim; both modes share the 100MB size guard, which bounds bytes read. Neither mode materializes a file's lines to take a page: a read walks the lines it shows and, when served, assigns each row's anchor in that same walk — so an unbounded read holds the lines it pages as its page, and the only other line array on a read is the snapshot store's lineage write, bounded by the anchor-space ceiling.
_Avoid_: unmanaged read

**mode-as-intent**:
The principle that the payload's `mode` field, not the tool name, selects the model's read contract — `served` (the editing-safe default: hashed, editable) vs `verbatim` (plain, consumable) — so the model always knows what it's getting. `outputFormat` is orthogonal: in `native` format the default `served` page is the host's line-numbered page and serves no anchors, while `verbatim` stays plain text ([ADR-0037](docs/adr/0037-output-format-native.md)).
_Avoid_: —

**payload contract**:
Each write tool has one canonical input. `apply_patch` is exactly `apply_patch({ input: string })`; `edit` is `edit({ file, edits, mode? })`, with every item carrying exactly one of `text`/`text_ref` and no item-level `file`. The host may append sandbox fields; no other field is part of either tool.
_Avoid_: patch language, command language, operation tag

**patch document**:
The text between `*** Begin Patch` and `*** End Patch`; it names one or more file operations in submission order. Empty or malformed documents are refused with `[E_PATCH_SYNTAX]` and a patch line number.
_Avoid_: edits array, batch payload

**inclusive anchor range**:
A pair of boundary anchors (`anchor_from`, `anchor_to`) identifying the first and last lines of a model-facing range; both boundaries are included. In `apply_patch` the same range is written `@@<a>` for one row or `@@<a>-<b>` for a span; in `edit` a single-line range may omit `anchor_to`, and a multi-line range names both ([ADR-0024](docs/adr/0024-optional-anchor-to-single-line-target.md)).
_Avoid_: hunk, region

**separator**:
The `│` character dividing a served row into `HASH│content`. The model copies only the build-width characters immediately left of it (3 or 4) into `anchor_from`/`anchor_to` for `edit`, or into `@@<anchor>` for `apply_patch`, and never emits the separator — in `text`, in anchors, or anywhere in the call — except under a `literal declaration`, which asserts the bytes are content.
_Avoid_: pipe, delimiter

**patch path**:
A path written in a patch header (`*** Add File:`, `*** Update File:`, `*** Delete File:`, `*** Move to:`, `*** Copy From:`, `*** Cut From:`). It must be workspace-relative or a workspace-internal absolute path; `..`, `.git` targets and symlink targets are refused.
_Avoid_: payload file, top-level file

**hunk**:
One unit of a patch file operation: a `fragment hunk`, an `identity hunk` or a `reference hunk`. Hunks in one file resolve against the pre-call baseline in order, with each window starting after the previous hunk's end.
_Avoid_: edit item, patch item

**DesiredContent** (internal):
The payload union built at the single admission boundary (`normReq`) from each validated wire item — the wire never names it. Arms: `literal` (the `text` content), `reference` (carrying `span` and `mode: "copy" | "cut"`), `empty` (the deletion the wire folds from `text: ""`); the engine switches over it exhaustively (`assertNever`), so a new arm fails `pnpm run typecheck` until handled.
_Avoid_: DesiredText (retired name), hand-written / span reference / none (retired arm words), payload enum (it is a union, not a closed tag)

**served hash echo**:
A candidate line that begins with the exact served anchor and reproduces the served content that anchor was served with, at any position (position-agnostic, content-matched) — tool output mistaken for file content. One such row suffices. Detection is evidence-only — the tool never gates on the shape of a line. Detected before dispatch/write, file stays byte-identical. Not a generic `^[A-Za-z0-9]{4}│` strip.
_Avoid_: hash echo (without served qualification — targets the unqualified condition name), anchor echo; served-qualified identifier (findServedHashEcho) is canonical, surface-qualified one (findEditHashEcho) is not

**literal declaration**:
The caller's explicit assertion, via `mode: "literal"`, that bytes reproducing served rows are intended file content; the sole escape from `E_SUSPICIOUS_TEXT`.
_Avoid_: force, override, bypass

**E_SUSPICIOUS_TEXT**:
Refusal that a patch body line copied a `served hash echo` — `[E_SUSPICIOUS_TEXT] Refused write to ${path}: line ${n} begins with the exact ${hash}│ anchor served for this session, path, and line ${servedLine}` or `Refused edit to ${path}: replacement line ${k} begins with the exact ${hash}│ anchor served for this session, path, and line ${servedLine}`. Evidence-only: it fires only when `text` reproduces a row actually served for this session, path, and line, never for the shape of a line — a `HASH│`-shaped line whose anchor was never served is written verbatim. The refusal names the reproduced row's real coordinate, states nothing was written, and carries the literal fragment (`mode: "literal"`) that escapes it. Omit the copied anchors from `text` and retry with the same anchors, or reassert under a `literal declaration`, the sole escape. Nothing was written. Deny, not strip — fail-loud, compensable.
_Avoid_: E_HASH_ECHO (ambiguous), E_SERVED_ECHO (retired name; the refusal is E_SUSPICIOUS_TEXT, see ADR-0019)

**pure mutation**:
The invariant that a hunk replaces exactly the resolved range with exactly the submitted or referenced bytes — no boundary dedup, prefix trimming or other silent rewrite. Verification failures reject; they never repair the model's intent.
_Avoid_: smart patch, autocorrection, dedup, autofix

**blocked hashes**:
The per-session set of configured-width anchors freed by mutations since the last full `read`. Allocation (`HashIdentity`) treats `used = bitset(oldHashes) ∪ bitset(blockedHashes)` so a freed anchor never re-binds for the session prior to a full re-read ([ADR-0002](docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md)).
_Avoid_: blocked, reserved, tombstone

**canon digest**:
`String(xxh32(canon(line)))` — the opaque canon identity `line_lineage.canon_hash` and `served_leases.canon_hash` store and compare, produced by the single `canonDigest` definition in `src/hashline/hash-identity.ts` ([ADR-0002](docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md)). Canon evidence is always a digest: the hash-allocation lineage writer, the served-row evidence scans (`findServedHashEcho`, `findServedPrefixMismatches`), and the drift rotated-survivor check all compare digests derived on demand from the lease that carries them, so raw canon line text is never persisted.

**epoch**:
The demoted per-(session, path) `served.snapshot_id` stamp, still persisted in the served mirror and exposed as `loadEpochId`, but superseded by CAS `file_snapshots` and `line_lineage` ([ADR-0001](docs/adr/0001-content-addressed-line-identity-cas-mvcc.md)). The patch pipeline never populates an epoch, and it is never consulted for verification or coordinates; concurrency and coordinate realignment are owned by leased `line_id` resolution.
_Avoid_: version, snapshot (global last-writer-wins `file_snapshots` table is file-level, not per-session)

**stat identity** (`stat_key`):
The `stat(2)` version stamp a served read observes and stamps on the snapshot row it materializes: `ino:size:mtimeMs:ctimeMs`, stored in `file_snapshots.stat_key`. A later read whose stamp matches adopts that snapshot without re-deriving every line; it resolves only its page's lineage and verifies each line's `canon_hash` before serving its anchor, falling back to the content-hash path on any mismatch ([ADR-0001](docs/adr/0001-content-addressed-line-identity-cas-mvcc.md)). `ctime` is the version witness because userspace can restore `mtime` but cannot set `ctime`. Distinct from the `epoch`, which is the per-session read snapshot; a stat key is store state, not session state.
_Avoid_: mtime check, file fingerprint (the content checksum is the fingerprint; the stat key names the version, not the bytes)

**canon** (canon_at_serve):
The whitespace-stripped form `line.replace(CANON_RE, "")` where `CANON_RE` is the frozen 28-code-point whitespace class (see `whitespace class` and [ADR-0002](docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md)), used to detect `S@3==S@3` whole-span where `hash==` still passes but `canon` differs → `E_STALE_RANGE`. Alone not enough without the `blocked hashes` whole-span signal (retired from verification with the mirror seam, #10; the set lives on as the hash-allocation guard). A canon is **file-scoped**: an anchor is unique only inside one file's allocation at the build width, so it travels with the anchor's lease and there is no process-wide hash→canon lookup ([ADR-0002](docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md)). Canon evidence is compared as a **canon digest** — `String(xxh32(canon(line)))`, exactly the value `line_lineage.canon_hash` / `served_leases.canon_hash` persist — so no canon text is stored: `served.canons` is written by no v7 code path and survives only as a legacy v6 storage shell (issue #151). An absent digest is absent evidence, so an evidence scan stays silent rather than refusing on the shape of a line.
_Avoid_: content (byte-level, not canon)

**E_LARGE_FILE**:
Refusal that the file exceeds the hashline size contract — more than 200,000 lines on the served read/apply_patch load path (`limitKind: "lines"`, served admission budget `SERVED_MAX_LINES`: the paged walk still retains one anchor per hashed line even for an unshown window — `walkLines` visits every line, `walkPage` assigns one anchor per visit — at ~6.1 MB of walked anchors plus the ~7.0 MB spelling-memo entry overhead over the same strings (`HASH_CACHE_MAX_ENTRIES`) plus the fixed ~1.76 MB allocator bitset, so 200,000 lines cost ~14.9 MB marginal worst case over the loaded text against the ~15 MB target (probe: `node --expose-gc scripts/measure-served-budget.mjs`); reporting the count when it is known; a `mode: "verbatim"` read is not capped), or hash-anchor space exhausted during allocation (`limitKind: "hash-space"`, the allocatable-anchor ceiling at the build width (14,776,336 at 4 chars — the full `62^4`; 238,328 at 3 chars — the full `62^3`; no spelling subset and no all-digit sub-cube is reserved, [ADR-0036](docs/adr/0036-bare-only-served-rows-and-remove-graph-diagnostics.md)), carrying no line count; live width record [ADR-0002](docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md)). The streaming gate reports a lower bound ("more than N lines") — its count is trip-instant, not a total; the preloaded gate counts the materialized text and reports the exact line count. Nothing was written; use `write` or a non-line-based approach for very large files.
_Avoid_: E_TOO_BIG (unclaimed code)

**E_UNKNOWN**:
The unexpected-error envelope: a throw that is not a `DomainError` (an invariant breach, a filesystem or store failure) is reported through the registry as `[MODEL] [E_UNKNOWN]` carrying only the error name and the first message line — never a scraped bracket token, never the verbatim dump. Serves no options by rule: no cause is knowable at all.
_Avoid_: E_UNSPECIFIED (unclaimed code)

**applied warning** (`W_*`):
The applied-path diagnostic tier: a `[W_*]` line reports a mutation that was applied, carrying the audience that owns it — `[MODEL]` lines are informational (the bytes were written, so no retry is needed) and `[USER]` lines render dimmed for the human. An `[E_*]` line reports a rejection; an applied mutation never emits one. The seven codes are `W_NEVER_SERVED_SHAPE`, `W_SERVED_PREFIX_MISMATCH`, and `W_NOOP_INSERT` (`MODEL`), plus `W_REVERSED_ANCHORS`, `W_UNICODE_LITERAL`, `W_LITERAL_BYPASS`, and `W_NOOP` (`USER`).
_Avoid_: E-tier code on a success; No action is required (retired sentinel, redundant with the tier)

**reversed anchors**:
An `anchor_from`/`anchor_to` pair whose resolved lines run opposite the slot order. Anchors carry no order, so reversal is a property of the resolved lines of the slot pair — never of the anchor strings. The tool heals the swapped pair and narrates `[USER] [W_REVERSED_ANCHORS]`; the retired refusal name must not be reused.
_Avoid_: E_REVERSED_ANCHORS (retired refusal; the healed notice is W_REVERSED_ANCHORS)

**noop**:
A call whose resolved range already contains the replacement text: nothing changed, so it is not a failure. The first no-op proceeds, the second identical no-op narrates `[USER] [W_NOOP]`, and only the third identical resend refuses as `[E_NOOP_LOOP]` (`NOOP_LOOP_THRESHOLD = 3`, `src/noop-guard.ts:103-148`).
_Avoid_: E_NOOP (no such code; the warn arm is W_NOOP, the refuse arm is E_NOOP_LOOP)

**remediation options**:
Refusals state facts. A served `Options:` list is the exception: two or more neutral, non-destructive moves that keep the model's choice, rendered only by the refusal that proved the cause and only for `MODEL` audience. Never a single directive, never prompt prose, never a success path. Curated: `E_SUSPICIOUS_TEXT`, `E_BATCH_ABORT`, `E_UNDO_UNAVAILABLE` ([ADR-0004](docs/adr/0004-model-tool-boundary-and-error-protocol.md)).
_Avoid_: remedy, suggestion, hint (one directive biases the next call)

**source of truth**:
The file bytes on disk plus the lease store (`served_leases`, snapshots, `line_lineage`) — the sole authority for retry coordinates. Rendered diff text is never the source of truth; coordinates resolve through leases, never by re-reading a projection.
_Avoid_: machine diff (a projection, not the table)

**projection**:
The single shared rendered diff — preview, applied, and human display render the same text with different context params — derived from the source of truth under a stated collapse contract. Informational only: hidden spans come in two kinds, each with a unified counted marker whose count equals its hidden span — untouched-span (middle gap; ` ... [N lines untouched] ...`, both cursors advance so following anchors stay at their true positions; hidden rows are addressable only through the leases the carrying serve grants) and deleted-span (removed run; ` - ... [N lines deleted] ...`, the count drives the old-side cursor); added spans are never hidden (the collapse invariant). The model path never consumes projection text as coordinate input.
_Avoid_: view (unqualified — name the audience), second diff (there is only one rendering), middle-gap marker (think spans, not gaps)

**pure view**:
A bash chain whose whole stdout is provably exactly one file's viewed lines: one `view` span (single-file `cat`/`head`/`tail`/`sed -n`/`nl` numeric print, or a sanctioned `cat |` line-filter pipeline) with every other `&&` segment (or every preceding `;` statement) `silent` ([ADR-0006](docs/adr/0006-ast-guarded-bash-view-interception.md)). Only a pure view is eligible for view replacement.
_Avoid_: safe command (safety is per-span-kind, never whole-command)

**slice view**:
A pure view naming a strict sub-range of the file (`head`/`tail` counts, `sed -n` print addresses, pipeline compositions). Served slice-accurately: exactly the computed intervals are previewed and leased, never the whole file ([ADR-0006](docs/adr/0006-ast-guarded-bash-view-interception.md)).
_Avoid_: partial read (a read concept; this is a bash classification)

**pass-through (bash view)**:
A bash result the hook returns byte-unmodified: not a pure view, or a view with any `unsafe` segment, or any guard failure (error, truncation, non-text). The fail-closed default — worst case is the status quo.
_Avoid_: skip (says nothing about what the model receives)

**silent segment**:
A segment in an `&&` chain (or preceding an unconditional `;` statement) provably emitting no stdout on success and not touching the viewed file. v1 set: `cd <literal-path>` (never `-`), `true`, `:` — closed by corpus census ([ADR-0006](docs/adr/0006-ast-guarded-bash-view-interception.md)), extensible only by audit.
_Avoid_: harmless command (harmlessness is unproven; silence is proven)

**span kind**:
The per-segment classification `silent` | `view` | `unsafe`. Unknown is `unsafe` — the kind system fails closed by default, so a new command shape is pass-through until audited, never intercepted until proven.
_Avoid_: risk level (this is a proof obligation, not a score)

**view replacement**:
The full-content swap of a pure view's tool result for the anchored slice preview under the page header `[Bash view: <file> (<N> lines total | lines A-B of <N> total)]`: zero duplication (unlike the write path's append), leases bound to the canonical disk re-read, never to bash stdout ([ADR-0006](docs/adr/0006-ast-guarded-bash-view-interception.md)).
_Avoid_: auto-read (the write-path append; this is a swap, not an addition)

**auto-read** (write hook):

The opt-in post-write append (`writeAutoRead`, default **off**): after a successful built-in `write` the plugin re-reads the written file and appends its page — in `anchored` format the `HASH│content` page under `--- Auto-read (hashline anchors) ---`, leasing those rows so the next `edit` needs no `read`; in `native` format the native-format page under `--- Auto-read (native format) ---`, which leases nothing and materializes no snapshot. Off, the write returns exactly what the native tool produced — a write's own content argument is never returned at full size. Either way the write hook's served hash-echo refusal stays active and `fs/observed` is published ([`dsh/write-hook.ts`](dsh/write-hook.ts), [ADR-0037](docs/adr/0037-output-format-native.md)).
_Avoid_: view replacement (that is the bash swap), read-back confirmation

**interval algebra**:
The exact line-set composition for pipeline slices: surviving source lines as ordered disjoint 1-indexed intervals over `[1..L]`, each filter stage (`head`/`tail` counts, `sed -n` addresses) mapping intervals to intervals by pure arithmetic — no content consulted, nothing estimated ([ADR-0006](docs/adr/0006-ast-guarded-bash-view-interception.md)).
_Avoid_: range math (intervals are sets; ranges are model-facing spans)

**transparent wrapper**:
A command prefix (`rtk`) that forwards a view command's bytes unchanged. Accepted in source positions only and unwrapped to the inner view shape — but never trusted: the stdout-verification gate (D9) re-checks every replacement against the observed bytes, so transparency is proven per call, not assumed per tool ([ADR-0006](docs/adr/0006-ast-guarded-bash-view-interception.md)).
_Avoid_: silent segment (silence is proven no-output; transparency is proven byte-identity)

**atomic view block**:
An individual statement or pipeline in a compound bash command evaluated for view or search interception.
_Avoid_: sub-command (ambiguous with subshell or git subcommand)

**sequential peeling**:
Deterministically verifying and slicing each statement's output left-to-right from a combined bash stdout stream.
_Avoid_: stream splitting, stdout demuxing

**static glue segment**:
A non-view statement emitting statically predictable output (e.g. literal quoted prints via `printf`) that can be cleanly peeled from the combined stdout stream.
_Avoid_: print segment (ambiguous with dynamic prints)

**redundant cd**:
A `cd` statement resolving to the active `effCwd`, treated as an inert silent no-op.
_Avoid_: duplicate cd, unnecessary cd

**canonical payload**:
The single argument shape a tool accepts from the model — for `read`, `{ file, windows?, mode? }` ([ADR-0003](docs/adr/0003-tool-payload-contracts-read-and-edit.md)). Caps, window resolution and row serving see only this shape.
_Avoid_: primary shape, new format

**render projection**:
The pure mapping from a tool's argument payload onto the shape pi's builtin renderer consumes, used only for TUI presentation. It never mutates the payload and never changes what is served to the model.
_Avoid_: display mapping, path fixup, view model

**legacy shape**:
An argument shape a tool no longer accepts but which survives in already-recorded transcripts. Rendering tolerates it; the schema rejects it.
_Avoid_: deprecated shape, backward compatibility, old format

**two roots**:
The physical separation between human-editable extension configuration (`settingsRoot`/`settings.json` under `~/.pi/agent/extensions/pi-better-edit/`) and internal MVCC SQLite state (`stateRoot`/`hash-store.sqlite` under `$XDG_STATE_HOME/pi-better-edit/`) ([ADR-0005](docs/adr/0005-store-janitor-two-root-lifecycle.md)).
_Avoid_: single-root config, shared config directory

**store janitor**:
The event-driven background SQLite maintenance runner invoked on `session_start` and `session_shutdown`, applying hard 7-day lease TTL deletion and conditional autocommit `VACUUM` ([ADR-0005](docs/adr/0005-store-janitor-two-root-lifecycle.md)).
_Avoid_: store worker, background daemon

**stdout byte gate**:
The fail-closed verification barrier in Bash view interception ensuring raw captured command stdout byte-matches the re-read disk slice before replacing tool output with anchored rows ([ADR-0006](docs/adr/0006-ast-guarded-bash-view-interception.md)).
_Avoid_: parser trust, unverified preview

**served key**:
The `(sessionKey, file, anchor)` identity a served lease is keyed by. In the dsh host the `sessionKey` is the agent's `exec.agent.id` (a string), so served state is per agent, never per process or per working directory ([`dsh/tools/context.ts`](dsh/tools/context.ts)); the live working directory travels alongside it from the committed `workingDirectory` service, with the session header as the pre-0.2.1 fallback.
_Avoid_: session id (the raw host id before it becomes the served key), user id

**host layer**:
The `dsh/**` adapter over the upstream hashline core: tool registration, filesystem and `CoreReadIo` bridging, sandbox escalation, UTF-8-only admission, prompt guidance, shell and write integration, and telemetry. It exists only because dsh has different services from pi; `src/**` semantics stay upstream, and an upstream merge never edits `dsh/**` ([`dsh/README.md`](dsh/README.md)).
_Avoid_: wrapper (it is the host adaptation, not a pass-through), plugin core

**shell view**:
The dsh pwsh/bash post-execute rewrite that replaces a whitelisted read-only file command's captured stdout with the viewed file's aligned `HASH│content` rows and serves them as leases, so a following edit can use them without a read. Anything the view cannot prove passes through byte-for-byte ([`dsh/shell-view.ts`](dsh/shell-view.ts), [`dsh/shell-hook.ts`](dsh/shell-hook.ts)). Under `outputFormat: "native"` the shell and grep views are pass-through: raw output is returned untouched, nothing is served or leased, no `fs/observed` is published and no `shell_view` metric is recorded ([ADR-0037](docs/adr/0037-output-format-native.md)).
_Avoid_: bash view (the pi name), terminal preview

**output-to-disk alignment**:
The `align()` step in `dsh/shell-view.ts` that maps each captured stdout line to a 1-based disk line with a strictly increasing match, using a search tool's own line numbers as hints when present. The view is served only when every output line has exactly one feasible disk position — its earliest and latest feasible positions agree — so a duplicated line can never be leased at the wrong occurrence.
_Avoid_: fuzzy matching, content diffing

**CoreReadIo**:
The read-only host IO port in `src/io-port.ts`: `resolve`, `stat`, `readRange`, `readFile` and `access`. The dsh read path consumes it through an optional `coreIo` dependency; `dsh/fs.ts` builds either the local adapter (`createCoreReadIo`) over `FileIO` or the `ctx.fs` adapter (`createCtxFsCoreReadIo`). A backend without `ino`/`ctime` identity skips ADR-0043 stat adoption and falls back to content hashing; mutation seams stay on `node:fs`.
_Avoid_: fs bridge (it is read-only), file API

**cursor** (shell-view alignment cursor):
The monotonic position `align()` advances through candidate disk positions while matching stdout lines. The forward pass records each line's earliest feasible position and the backward pass its latest; the view is accepted only when the earliest and latest arrays agree, proving the strictly increasing match is unique (`dsh/shell-view.ts`).
_Avoid_: cursor position (UI), index

**insertion slot**:
The `after`/`before` payload keys of an `edit` item: each carries the exact lines to place immediately below or above the single line `anchor_from` names, so a pure insertion never restates the anchor line. Both normalize to the same `DesiredContent` arm `{ kind: "insert", side, text }` that `at` + `text` produces ([ADR-0025](docs/adr/0025-insertion-payload-slots.md), [`src/payload-contract.ts`](src/payload-contract.ts)).
_Avoid_: insert payload, at-text insertion (the older spelling), append (it is anchored, not file-end)

**syntax health**:
The post-commit check in `dsh/syntax-health.ts` that parses a file before and after an `edit` and appends one `[W_SYNTAX]` warning only when the call ADDED parse errors to a previously clean file. It never blocks a call: no grammar, an abort, a read failure or a parser crash all mean silence ([ADR-0027](docs/adr/0027-post-edit-syntax-health.md)).
_Avoid_: validation, lint (it is a new-error signal, not a rule set), pre-commit gate

**bundled grammar**:
A pinned tree-sitter `.wasm` shipped inside the package under `grammars/<language>-<version>-<sha256[0..16]>.wasm`, verified against the committed manifest before parsing. `requestGrammar` resolves cache, then bundled asset, then the lazy fetch ([ADR-0026](docs/adr/0026-bundled-tree-sitter-grammars.md), `src/bundled-assets.ts`).
_Avoid_: embedded parser, offline cache (the cache is the state-root copy, the bundle is the shipped one)