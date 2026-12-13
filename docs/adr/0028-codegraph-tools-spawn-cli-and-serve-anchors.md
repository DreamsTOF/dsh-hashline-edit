# ADR-0028 — Codegraph Tools Spawn the CLI and Serve Anchors

Date: 2026-11-24

## Status

Accepted

> **Superseded by:** [ADR-0036](0036-bare-only-served-rows-and-remove-graph-diagnostics.md) — the `codegraph_*` surface, its `codegraph` switch, the `codegraphPath` key and the `tool:codegraph` prompt section are all removed

## Context

A dsh agent asked to explore an indexed codebase had one route: the external `codegraph` MCP server.
That route costs a second server in the composition, and what it returns is plain tool text — the
model can read a symbol but cannot edit it without a separate `read`, because a plain MCP result
carries no anchors.

The plugin already owns the two things that make that text editable: the governed decode in
`dsh/tools/read.ts` and the serve seam behind it. The only open question was where the graph answers
should come from.

## Decision

Ship an optional read-only tool surface in `dsh/codegraph/`, off unless the `codegraph` switch is on.

**Spawn, do not import.** `dsh/codegraph/cli.ts` resolves one executable and runs it once per call;
no codegraph code is linked into the bundle. Importing the library would put a second module graph, a
worker pool and, for some subcommands, a daemon inside the host process — a lifecycle this plugin does
not own and would have to tear down on every agent unmount. The CLI prints exactly the rendering the
codegraph MCP server returns, so a composing host loses nothing by dropping the MCP server, while this
plugin gains the chance to post-process the text.

**Serve, do not forward.** `dsh/codegraph/view.ts` takes the printed source for
`codegraph_explore`, `codegraph_node` and `codegraph_context`, re-reads the same blocks from disk
through the read tool's governed decode, and serves them through the same seam `read` uses:
`HASH│content` rows, leases, snapshot state, and the anchors `apply_patch`/`edit` accept directly. A
block that does not verify byte-for-byte against disk is returned exactly as codegraph printed it —
never with a guessed anchor, because a fabricated anchor is worse than an unanchored answer. The five
location-only tools (`codegraph_search`, `codegraph_callers`, `codegraph_callees`,
`codegraph_impact`, `codegraph_implementations`) serve nothing and lease nothing.

**Bound the project to the repository.** `dsh/codegraph/project.ts` resolves the project from an
explicit `projectPath` argument when one is given, else from the nearest `.codegraph` at or above the
session working directory. An ancestor index is accepted only when that ancestor is a repository root
(has `.git`); a nested repository without its own index is reported as unindexed rather than answered
by a parent index. A `.codegraph` sitting in a home directory must not capture every unrelated
directory below it.

**Report expected failures as text.** `dsh/codegraph/tools.ts` returns a missing CLI, a missing index,
the 120 s timeout, a non-zero exit (with the CLI's stderr) and empty output as ordinary successful
results carrying guidance: name `codegraphPath` and the install step, treat indexing as the user's
decision (ask before `codegraph init`), and suggest `codegraph sync` for an empty answer. These are
the normal states of an optional feature, not exceptions, so they must not be tool errors a model
retries blindly.

**A fourth live switch, plus one string key.** `codegraph` is the fourth volatile boolean switch
beside `read`, `applyPatch` and `edit` (schema default `false`; `cordis.patch.yml` ships `true`), so
flipping it remounts the agent without a rebuild. It is opt-in and needs the external CLI and an
indexed repository, so an unindexed checkout gets guidance instead of tools. `codegraphPath`
(string, default `""`) is not a switch: it pins an executable outside `PATH`, and the empty default
means the first runnable `codegraph` on `PATH` — a deliberate default, because a pinned path would
rot on the next reinstall. A Windows `.cmd` shim resolves to
the node script behind it (installer layout `<root>/node.exe` + `<root>/lib/dist/bin/codegraph.js`,
npm layout `node_modules/@colbymchenry/codegraph/dist/bin/codegraph.js`) so no shell quoting or
`cmd /c` is involved.

**Minimum 1.6.4.** The `context` and `implementations` subcommands and the extraction engine behind them
ship in 1.6.4; 1.6.2 has no `implementations`. The index must be built by codegraph itself
(`codegraph init`) and refreshed with `codegraph sync`. Later subcommands (`trace` and others) stay
out of scope until they ship: this surface mirrors the CLI it finds, and each addition is a new
decision about whether that subcommand's output can be verified against disk.

## Consequences

- The graph tools are optional and absent by default; an unindexed checkout, a CLI-less machine and a
  `read`-only profile all behave exactly as before.
- Anchored graph answers chain with the mutation tools: `codegraph_node` on a symbol, then `edit` on
  the rows it served, in one round trip with no intermediate `read`.
- One subprocess per call is a real cost — CLI startup on a large index is tens of milliseconds. A
  daemon or a long-lived connection would be faster and is deliberately not built, because it
  reintroduces the process the host would then have to own.
- Only a verified block receives anchors, so a codegraph rendering quirk degrades to plain text
  instead of a wrong edit; the model can still fall back to `read` on the file.
- The prompt section `tool:codegraph` loads `prompts/codegraph-guidelines.md` and registers only while
  the switch is on, so a disabled surface leaves no guidance pointing at missing tools.
