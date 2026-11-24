# ADR-0016. Built-in Grep Results Are Served as Anchored Rows

Date: 2026-11-03

## Status

Accepted

## Context

The shell view serves whitelisted `pwsh`/`bash` file views as editable `HASH│content` rows, so a following `edit` needs no `read`. The built-in `grep` tool (`@deepseek-ai/dsh-tool-fs-search`) had no such path: its result is a plain `{ matches: [{ path, lineNumber, line }] }` list, so the model had to `read` a file after searching it — a whole extra turn for the exact lines it had already seen. The host caps inline grep output itself (`maxInlineTokens: 12500`), and the plugin must not blow the model's context by serving a larger result.

## Decision

The built-in `grep` result joins the same `tools/post-execute` listener as the shell view (one listener, two branches). When the result's canonical value is the grep shape, the hook groups matches per file, decodes each file as strict UTF-8, and checks every hit line byte-for-byte against the file's current line at the reported number. Only then does it serve the grouped rows through `serveFileLines` under the `[Bash search (anchors)]` banner, with one page header per file and bare `HASH│content` rows.

The host's spill policy is applied before the first lease: at most `GREP_INLINE_MAX_MATCHES = 250` matches and at most `GREP_VIEW_MAX_INLINE_TOKENS = 12_500` inline tokens, where the host estimate is `ceil(chars / 4) + 4` (`@deepseek-ai/dsh-token-meter/estimate`). A result that is empty, failed, over either cap, non-ascending or duplicated, forged/stale against disk, or not a grep value is returned as the identical decision object with zero leases. A nested `run_code` dispatch of a tool whose own value declares the anchor is served through that value instead (see the amendment).

### Considered Options

- **Add a separate grep tool** — rejected: it duplicates the host's search surface and forces the model to choose between two search tools.
- **Trust the grep result's line numbers without a byte check** — rejected: a stale or forged match would lease the wrong line; the shell view already proves every served line against disk, and the grep view must meet the same bar.
- **Always require a `read` after grep** — rejected: that is the status quo this decision removes; the lines were already shown.
- **Serve without a budget** — rejected: a large recursive grep would flood the model's context and break the host's own inline-spill contract.

## Consequences

- `grep` → `edit` works without a `read` for the hits the model actually sees; a result over 250 matches or 12,500 tokens passes through unchanged, so the host's spill path still owns very large results.
- The plugin now depends on the host grep value shape and the shell hook's single-listener registration; a host grep shape change must update `grepMatchesOf` and the tests.
- A non-UTF-8 file in the grep result makes the whole result pass through: the plugin does not serve rows it cannot verify.
- `dsh/grep-view.test.ts` (10 cases) pins the serve path, the exact budget boundary and the zero-lease pass-through; removing the branch makes 4/10 fail.

## Amendment: the nested `run_code` lane

The original decision served the anchors into the result *content* only, and a nested `run_code` dispatch was excluded because it has no model-facing content channel. In PTC mode every call is nested, so that exclusion silently disabled the whole contract: the model read the `Line N: …` fallback and had no anchor to edit.

That lane is now served through the value, for a tool whose own value schema declares the anchor — this plugin's `rg`, whose matches carry `hash`. The view writes each served anchor onto the canonical value, the tool's own renderer turns those rows into the same `[Bash search (anchors)]` page, and the content rewrite stays for the host-owned `grep` value, whose schema (`additionalProperties: false`) cannot gain a field. The built-in `write` tool's auto-read is the same shape of limit: it appends rows to the model-facing content, and its host-owned value cannot carry them, so a nested write caller reads back with `read`. Every pass-through condition above is unchanged: an unserved or unverifiable result records zero leases and carries no anchor.
