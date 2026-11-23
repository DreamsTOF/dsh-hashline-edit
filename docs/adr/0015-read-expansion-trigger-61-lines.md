# ADR-0015. Read-Expansion Trigger Is 61 Lines

Date: 2026-11-03

## Status

Accepted

## Context

ADR-0008 shipped read expansion with a 24-line trigger: the folded requested span had to be at most 24 lines before the tool widened it to the enclosing block. That number was an initial-port choice, not a measured one.

The 2026-11-03 request analysis over the local served-read population changes it. Refused reads (the ones that would have widened but did not fire under 24) cluster in the 25-40 line bucket (66), 41-60 (38) and 61-100 (38), with one read above 200 lines; the median refused read is 61 lines. The old trigger covered only about 9.6% of observed read requests, while a 61-line trigger covers about 75.3% (both shares are distribution estimates from the served-request distribution; the replay tool requires a pi session corpus that is absent on this host, so a before/after replay measurement is not available — see `docs/agents/read-expansion-replay.md`).

## Decision

`TRIGGER_MAX` is 61, a single constant in `src/read-expansion/span-expansion.ts`. Folding still happens before the trigger test, the caps stay 80 lines of code, 80 lines of Markdown and 40 lines of plain text, and a block over its cap is still refused rather than clamped (the Markdown clamp remains the one exception).

Language coverage is unchanged except for the additions: TypeScript/TSX, Python, Go, Rust, Java and Vue (pinned tree-sitter wasm, SHA-256 verified; shipped in the package since [ADR-0026](0026-bundled-tree-sitter-grammars.md), fetched lazily only for a manifest entry with no shipped asset) plus Bash through the existing `unbash` parser. Vue widens only top-level `template`/`script`/`style` blocks and does not parse embedded JS/TS; a malformed SFC whose root has a parse error never widens. SQL is not adopted: real migrations largely fail to parse and `.tql` is a Java template, not SQL (`docs/spec/sql-vue-feasibility-gate.md`).

### Considered Options

- **Keep 24** — rejected: it leaves most re-read requests at the old two-call cost and the measured refused-read median sits well above it.
- **Raise to 40** — rejected: still below the median, so the majority of refused reads would stay refused.
- **Raise to 100 or unbounded** — rejected: the 61-100 bucket has the same mass as 41-60, and wider triggers widen large blocks whose extra lines are mostly waste; ADR-0008's cap discipline exists for that cost.
- **Per-language triggers** — rejected: no evidence supports a different median per language, and more knobs make the behaviour harder to explain.

## Consequences

- More reads widen, so more rows are served and leased; the served-window invariants (superset of the requested window, one lease per row) are unchanged.
- Java coverage is measured on a 320-file corpus with 0 parse failures and 4402/4402 member probes matching the real boundary. Vue coverage is measured on 184 files, 183 of which parse; the one malformed SFC (`map.vue:207`, duplicated `</style>`) declines and serves the exact window.
- The replay acceptance gate (same-file re-read fall at least 20% relative, waste not rising, at least 200 served-mode reads per language) still cannot run on this host; the trigger change rests on the distribution estimate above and must be re-checked when a pi transcript corpus is available.
- `prompts/read.md`, `prompts/read-guidelines.md`, `README.md`, `docs/agents/read-expansion-replay.md` and ADR-0008 now say 61; no 24-line trigger claim remains in live docs.
