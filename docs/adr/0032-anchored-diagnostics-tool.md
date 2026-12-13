# ADR-0032 — The Diagnostics Tool Spawns a Toolchain and Serves Anchored Error Rows

Date: 2026-11-24

## Status

Accepted

> **Superseded by:** [ADR-0036](0036-bare-only-served-rows-and-remove-graph-diagnostics.md) — the `diagnostics` surface, its switch and the `tool:diagnostics` prompt section are all removed

## Context

A model asked to "fix the build errors" has one route today: run the build in a shell, read a wall of
compiler output, then `read` every file that output names, then edit by anchor. The last two steps
are exactly what this plugin already collapses — its read seam serves `HASH│content` rows — but the
first step, knowing *where* the errors are, still arrives as prose the model must re-parse by eye.

Every supported toolchain already prints that prose in a machine-readable form: `cargo` (and
`cargo clippy`) print one JSON object per compiler message, and `tsc --pretty false` prints
`file(line,col): error TSxxxx: message` plus indented detail. Both name a file, a line and a column,
which is everything a served row window needs.

## Decision

Ship an optional tool `diagnostics` in `dsh/diagnostics/`, off unless the `diagnostics` switch is on.

**A tool, not shell interception.** `dsh/shell-view.ts` can only rewrite output that *is* a file view:
its rows must align one-to-one with the file's own lines. Compiler output is a report — its lines name
files rather than reproduce them — so anchoring it in the shell hook would mean the hook knows every
toolchain's format and silently rewrites a command the user asked to run, whose exit code and full
output belong to them. A tool is explicit: the model asks for diagnostics, one process runs in the
project directory, and the result is either rows or guidance. It also keeps the switch's blast radius
to one schema.

**A fixed toolchain list.** `cargo-check`, `cargo-clippy` and `tsc`, and nothing else. Each has a
machine-readable mode whose shape `dsh/diagnostics/parse.ts` pins in tests; a generic "parse any
linter" mode would guess at formats and mis-map a file:line pair, and a wrong anchor is worse than no
anchor. Adding a toolchain is a new decision about whether that output can be parsed and its paths
resolved (`cli.ts`'s enum and `PLANNED_ARGS` are the two places it would grow).

**Two locators, still no shell.** `resolveCargoInvocation` takes the first runnable `cargo` on
`PATH`; a `.cmd`/`.bat` shim is refused unless a real `cargo.exe` sits beside it, because running a
shim needs a shell and a shell re-quotes the arguments. `resolveTscInvocation` prefers
`node_modules/typescript/bin/tsc` at or above the project directory — the version the project compiles
with — and only then a `tsc` on `PATH`, whose npm shim resolves to the same script; both run under
`process.execPath`. No platform-existence probe is cached: resolution is a `PATH` scan plus a few
`existsSync` calls, which is cheaper than the subprocess a `--version` probe would spend.

**Serve line ± N, mark in the header.** For each selected diagnostic `dsh/diagnostics/view.ts` serves
`[line - contextLines, line + contextLines]` through the read tool's own `serveFileLines` seam, so the
rows carry the governed decode, the leases and the snapshot state a following `edit`/`apply_patch`
accepts. The rows stay byte-identical to a `read` page — a marker inside a row would be text the file
does not contain, and the row would no longer be its own line. The diagnostic is marked in the header
above the block instead: `error[E0308] mismatched types — crates/x/src/queue.rs:41:9`. Every served
row is re-checked against the decoded line before it is returned, and an unservable diagnostic is
counted as skipped rather than guessed over.

**Cargo paths are resolved by walking up.** `cargo` prints `file_name` relative to its workspace root,
while the tool runs in the requested `cwd`, which may be a member crate. `cargo metadata` would answer
exactly, but it is a second process per call and a second JSON shape to parse; instead the view tries
the printed path against `cwd` and then each ancestor until a file exists. An absolute printed path
(a dependency outside the workspace) is used as printed.

**Report expected failures as text.** A missing toolchain, an unusable project directory, a missing
`tsconfig.json`, the 120 s deadline and output that carries no parseable diagnostic all return
ordinary successful results carrying guidance, exactly as the codegraph surface does: these are normal
states of an optional surface, not exceptions a model should retry blindly. The distinctions the text
keeps are the four a caller can act on — *the tool did not run*, *it ran and did not finish*, *it ran
and failed*, *it ran and its output was not a diagnostic report* — plus the last 40 lines of each
stream when output did not parse. A run that passed its deadline is reported as a timeout only: its
partial output is never presented as a successful report.
An unknown `tool` stays the one hard refusal: the parameter schema rejects it before the tool body
runs, because a caller bug the model cannot send is not an environment state to work around.

**tsc's project assumption.** The `tsc` invocation is `--noEmit --pretty false` with no `--project`;
`tsc` therefore resolves the project config from the directory upward. A directory with no
`tsconfig.json`/`jsconfig.json` at or above it is reported as guidance *before* spawning, because the
alternative is `TS18003`, which names no file and would present as "output did not parse".

**A fifth live switch.** `diagnostics` is a volatile boolean (schema default `false`;
`cordis.patch.yml` ships `true`) beside `read`, `applyPatch`, `edit` and `codegraph`. It registers on
the agent scope and the root scope through the same collision-tolerant helper codegraph uses, so a
taken name costs that one schema and a warning rather than the rest of the toolset. The
`tool:diagnostics` prompt section (default order 1250, no `orderName` slot) loads
`prompts/diagnostics-guidelines.md` and registers only while the switch is on.

## Consequences

- The surface is optional and absent by default; a machine with no Rust or TypeScript toolchain, or a
  switch left off, behaves exactly as before.
- Anchored errors chain with the mutation tools: one `diagnostics` call, then `edit` on the rows it
  served, with no intermediate `read`.
- One subprocess per call is the cost. A cold `cargo check` compiles the whole workspace; the tool
  does not cache, because a cached report is stale the moment the model edits a line the report named.
- Only a resolvable, decodable window gets rows, so a stale report (a line past the file's end, a file
  deleted since the build) degrades to a counted skip instead of a wrong anchor.
- Rendering is per diagnostic, not grouped per file: the tool contract asks for one header, its label
  and its snippet per diagnostic, so two errors in one file serve two overlapping windows. Grouping by
  file (as the pi-lens renderer does) would halve those rows but would drop the per-diagnostic marker,
  which is what makes the block self-explanatory.
- A project whose lint is eslint/biome/something else gets guidance that the toolchain list does not
  include it; widening the enum is a deliberate follow-up, not a fallback.
