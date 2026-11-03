# ADR-0011. Shell View: pwsh Output-to-Disk Alignment and Post-Execute Value Rewrite

Date: 2026-11-03

## Status

Accepted

## Context

Agents often inspect files through `pwsh` commands such as `Get-Content`, `type`, `cat`, `Select-String`, or `rg` instead of calling `read`. Raw stdout has no hashline anchors and records no served leases, so the next `edit` either fails with a never-served rejection or forces the model into a redundant `read` turn. The shell view must make a whitelisted, provably pure file view editable without changing the semantics of arbitrary shell output.

The alignment problem is not text matching in the abstract. The captured stdout may be transformed by PowerShell formatting, may carry a trailing-newline convention different from the file, or may contain duplicate lines whose row position is genuinely ambiguous. A transformation that guesses a line number could serve an anchor for the wrong disk line — the exact silent corruption the core's lease model exists to prevent. Truncated captures are worse: the bytes in hand are not the bytes on disk, so no line mapping can be proved.

## Decision

We will intercept `pwsh` file views in a `tools/post-execute` listener and replace only the canonical value's stdout text with anchored rows served through the read tool's own seam when, and only when, the command and its output can be aligned uniquely to the file on disk.

1. **Whitelist.** `dsh/shell-view.ts` parses only one-file, read-only views: `Get-Content` with an optional `Select-Object -First`/`-Last`/`-Skip` bound, `type`/`cat` with one path, `Select-String` with an explicit single file, and `rg` with an explicit single file. Wildcards, multiple files, unknown switches, redirection, pipelines with unmodelled stages, and every non-described command return no plan.
2. **Alignment.** The captured stdout lines are matched against the governed decode of the disk file. The match must be strictly increasing and unique; duplicate content without a unique positional match is ambiguous and refuses. `Select-String`/`rg` line hints narrow the candidate rows, and the selected range is re-verified against the disk text.
3. **Serve through the read seam.** A successful plan calls `serveFileLines` with the same `agent.id` session key as `read`, so governed decoding, stat adoption, snapshot materialization, and leases are exactly those a read would create. The rows are `HASH│content` rows and a following `edit` can use them without a re-read.
4. **Post-execute value rewrite.** The hook runs after the shell tool's own `post-execute` chain has accepted the result. It replaces only the foreground stdout `text` in the canonical value (both the canonical flat shape and the host-shim nested shape are understood); stderr, exit code, signal, sandbox facts, and every other field are copied untouched. The value is what is rewritten — not the separately rendered `content` — because the shell tool declares a canonical value plus a render projection, and rewriting only one view would desynchronize them.
5. **Fail closed.** A failed call, a non-accepted decision, a non-shell tool, a missing/empty foreground stdout, a truncated capture or spill file, a non-whitelisted command, ambiguous alignment, an unreadable/oversized target, or any planning error passes the original result through byte-for-byte. The hook logs a diagnostic where appropriate and never throws through the tool boundary. There is no heuristic fallback and no partial rewrite.

### Considered Options

- **Regex-based shell command interception** — rejected: quoting, aliases, switches, redirects, and PowerShell formatting defeat command-line regexes; a false positive can mis-anchor a real file edit.
- **Append an anchored read block after the raw output** — rejected: duplicates the file content in context and doubles the token cost the read tool is designed to avoid.
- **Rewrite `content` instead of the canonical value** — rejected: the shell definition renders from its value; changing only the rendered content leaves the two projections inconsistent and downstream consumers see the wrong bytes.
- **Intercept arbitrary shell stdout** — rejected: commands with side effects or display transforms cannot be proven to be a file view; passing them through untouched is the only safe boundary.
- **Guess line numbers for ambiguous duplicates** — rejected: a duplicate line has no unique disk position without a hint, and a guessed anchor would serve the wrong line. Refusal is cheaper than corruption.

## Consequences

- A whitelisted shell view can be edited immediately; the model avoids a redundant read turn.
- Raw shell output is preserved on every failure path, so a shell command never becomes less useful because the view feature is enabled.
- The whitelist is intentionally small and Windows/pwsh-shaped; new command forms need parser and alignment tests rather than a broader fallback.
- The value-rewrite contract is tied to the shell tool's declared value/render pair; a host that changes that pair must update the hook and its tests.
- Background and the exact parser/alignment rules are in [`dsh/shell-view.ts`](../../dsh/shell-view.ts) and the hook in [`dsh/shell-hook.ts`](../../dsh/shell-hook.ts).

## Amendment (0.1.1): paged windows and the page header

A live session paged a Markdown file with `Get-Content <file> | Select-Object -Skip 84 -First 16` and got raw stdout back. The whitelist admitted exactly one `Select-Object` bound, so the natural "show me lines 85-100" shape was unmodelled, and served views dropped the line positions the raw output had named.

Three changes, same boundary:

1. **`-Skip N -First M` is an exact window.** Either flag order parses to `{ kind: "window", skip, count }`; the view is admitted only when stdout has exactly `min(count, total - skip)` lines and the first aligned disk line is `skip + 1`. `-Last` refuses pairing — skip-then-last names no window that can be proved, so it passes through.
2. **Served views print the shared page header.** `plan` prefixes the header built by `src/file-content/served-header.ts`: `[Bash view: <file> (lines a-b of N total)]`, or `(<N> lines total)` for a whole-file view. The grammar is the upstream one, not a new dialect, so the shell view and the read tool now name a range the same way and the positions the raw output used to carry stay visible.
3. **`$var` paths refuse at parse.** A token beginning with `$` is not a path this seam can resolve; refusing it in `usablePath` moves the decision to parse time instead of letting a doomed file read fail later.
