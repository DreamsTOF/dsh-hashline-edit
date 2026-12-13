# ADR-0033 — A Dedicated `rg` Tool Spawns the System Ripgrep and the Native `grep` Is Hidden

Date: 2026-11-25

## Status

Accepted

## Context

The plugin already turns a `grep` result into anchored, editable rows: `dsh/shell-hook.ts` re-reads every
matched line from disk, serves it as `HASH│content` and leases it, so the following `edit` needs no
`read`. The search itself, however, belongs to the host's `@deepseek-ai/dsh-tool-fs-search`: one fixed
argv (`--json --regexp=… --glob=… -- <path>`) against the ripgrep binary vendored inside
`@vscode/ripgrep`, with a three-field schema (`pattern`, `path`, `include`).

Two consequences matter on the machines this plugin is installed on, where ripgrep is already a
first-class user tool. The binary that runs is the one the host happened to vendor, not the `rg` the user
keeps current; and the options ripgrep offers for the search itself — case folding, fixed strings, whole
words, hidden files, ignored files — are reachable only by writing a shell command, which is exactly what
the anchored read path exists to avoid.

## Decision

Ship a tool named `rg` in `dsh/rg/` that executes the system `rg` (or the `rgPath` executable) as one
spawned process with a plain argv vector, accepts the host grep's three arguments plus
`ignoreCase`, `fixedStrings`, `wordMatch`, `hidden` and `noIgnore`, and returns the host grep's
canonical value shape `{ matches: [{ path, lineNumber, line }] }`.

The name is `rg`, not `grep`, and that is a deliberate part of the contract:

- a call named `rg` cannot be confused with the built-in `grep` tool or with a shell `grep`/`rg`
  command, so the model cannot "re-aim" a familiar name at a different engine by accident;
- nothing is won by same-name shadowing here, and something is lost: a same-name registration is
  invisible to the hide layer's guard, which addresses hidden tools by name only.

While the `rg` switch is on, `dsh/index.ts` therefore disables the native `grep` through the
native-hide lane (`hiddenToolNames: ["grep"]`): the deny probe removes it from the agent's tool view, the
guard answers any residual binding with wording that names `rg`, and `tool:grep` is emptied so the profile
never describes a tool it does not have. The replacement ships its own brief — `tool:rg`, read from
`prompts/rg-guidelines.md` — registered in the native `TOOL_GREP` prompt slot so the search guidance keeps
its place in the assembled prompt.

Because the value shape is the native one, the existing grep view serves this tool's matches with no
change at all: the view now routes on both names (`grep` and `rg`), serving stays owned by one seam, and
the tool itself never grants an anchor.

Expected states are successful text results, not tool errors: no `rg` on `PATH` (guidance naming
`rgPath` and the install step), a pattern ripgrep rejects (its stderr tail), an unreadable target, the 30 s
deadline, and a capture overflow where the run was too large to parse. Only an empty `pattern` or a
malformed `include` — a caller bug the model can avoid — is a hard argument error.

## Considered Options

- **Extend the existing tool instead** — rejected: its argv is fixed in the host package, and its schema is
  a host-owned surface this plugin may only shadow, not widen.
- **Name the tool `grep` and shadow the native tool by name** — rejected: the shadow leaves the native
  schema's identity in place (a residual binding cannot be distinguished from the replacement by the
  hide layer's name-addressed guard), and a `grep` call would silently mean a different engine than the
  shell command of the same name the model also knows.
- **Remove the native grep and also drop its brief silently** — rejected: without a replacement brief the
  model loses the "one call serves anchors" guidance that makes the tool worth having; `tool:rg` carries it.
- **Run ripgrep through `ctx.subprocess`** — rejected: that service is not injected (`inject` lists only
  `agents`, `tools` and `systemPrompt`), which is why the codegraph and diagnostics surfaces — since removed
  by [ADR-0036](0036-bare-only-served-rows-and-remove-graph-diagnostics.md) — spawned their CLIs directly.
- **Ship or refresh a vendored ripgrep** — rejected: the point is the user's own `rg`, its version and its
  `RIPGREP_CONFIG_PATH`; vendoring would recreate the problem this decision solves.

## Consequences

`rg` defaults to `true`, so installing this version replaces the native search surface by default;
setting `rg: false` restores the native `grep` and its brief live, without a rebuild. A machine with no
`rg` gets guidance from every `rg` call instead of a silent fallback to the native tool, which is the
intended report for a personal plugin whose one external precondition is ripgrep itself.

Evidence lives in `dsh/rg/command.test.ts` (admission, argv, transport), `dsh/rg/cli.test.ts` (locator
precedence, real spawn), `dsh/rg/view.test.ts` (retention, text, card metadata), `dsh/rg/tools.test.ts`
(every expected state plus a real `rg` end-to-end call), one case in `dsh/grep-view.test.ts` proving this
tool's value becomes the anchored search page a following `edit` applies, and `dsh/guidance.test.ts` pinning
that `tool:rg` registers only with the switch and lands in the `TOOL_GREP` slot.
