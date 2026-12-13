# ADR-0034 — Line-Number Gutter and the Two-Token Anchor Codebook

Date: 2026-11-26

## Status

Accepted — extends [ADR-0020](0020-configurable-anchor-width-3-4.md) (the width is a build-time setting) and [ADR-0002](0002-tokenizer-stable-4-character-anchors-canon-v3.md) (anchor derivation); supersedes ADR-0020's width-3 capacity and generation figures.

> **Superseded by:** [ADR-0036](0036-bare-only-served-rows-and-remove-graph-diagnostics.md) — the line-number gutter and both anchor reservations are removed; served rows are bare and the full base62 space is allocatable

## Context

Served rows must carry a human-legible line position while the anchor stays tokenizer-stable enough for the model to reproduce it exactly. Two forces shape the text the model sees.

The display prefix. A bare `HASH│content` row forces the model to count rows to infer line position. A line-number prefix helps the reader, but the separator it uses decides whether the anchor keeps a hard token boundary: measured on the DeepSeek-V4.1 tokenizer, `12→HASH` keeps the anchor's two-token boundary for 100% of anchors, while `12: HASH` merges the space into the anchor's first token for about 23% of anchors (only ~77% stay two-token).

The anchor alphabet. At width 3 the `62^3 = 238,328` base62 spellings are not equally tokenizer-stable — some tokenize to one token and many to three. Only 157,943 spellings tokenize to exactly two tokens. Drawing width-3 anchors uniformly from the full cube therefore mixes one-, two- and three-token anchors, which hurts reproduction.

Width 4 is unaffected by the width-3 codebook; it keeps the historical all-digit reservation.

## Decision

1. **Display-only line-number gutter, arrow by default.** Every served row is prefixed with `<n>→` (`12→`, U+2192) by default, or `<n>: ` in the opt-in native gutter; a folded range row uses `12..30→` / `12..30: `. The gutter is presentation only: the anchor is the build-width characters immediately left of `│`, and the gutter never participates in addressing. `PI_BETTER_EDIT_ROW_GUTTER` selects `arrow` (default) or `native`; native exists only for A/B measurement.
2. **Two-token codebook at width 3.** Width-3 anchors are drawn only from the 157,943 base62 three-character spellings (of 238,328) whose DeepSeek-V4.1 tokenization is exactly two tokens, so every served width-3 anchor reads as a stable two-token unit. Width 4 keeps the historical rule: the all-digit sub-cube is reserved and never allocated (`62^4 − 10^4 = 14,766,336` usable).
3. **Width-3 generation raised 2 → 3.** `anchorGenerationFor` maps width 4 → 1 (unchanged) and width 3 → 3; any future width → `100 + width`. A width-3 build is therefore a one-time hard generation miss — existing width-3 anchors and stores are re-read once, never silently mixed.

### Considered Options

- **Native `<n>: ` gutter as the default** — rejected: the space merges into the anchor's first token for ~23% of anchors (only ~77% keep the two-token boundary), while `12→` keeps 100%. Native is retained only as an A/B measurement arm.
- **No gutter (bare `HASH│content`)** — rejected: the model loses the line-position reference the gutter restores at no cost to the anchor.
- **Full `62^3` width-3 space** — rejected: uniform allocation mixes one-, two- and three-token spellings; the codebook concentrates on exactly the two-token set.
- **Keep the width-3 digit-subtraction rule (`62^3 − 10^3`)** — superseded: it stabilised the digit-vs-line-number confusion but still admitted three-token spellings; the two-token codebook subsumes that concern at width 3.

## Consequences

- A width-3 build re-derives every anchor once (generation 2 → 3); width-4 stores are untouched (generation 1).
- The width-3 usable space drops from 237,328 to 157,943 spellings, which sits below `SERVED_MAX_LINES` (200,000) — at width 3 the `hash-space` ceiling can bind before the line cap for very large files; width 4's 14,766,336 stays well above it.
- The model now sees a line number on every served row while the anchor definition is unchanged: the anchor is still the build-width characters immediately left of `│`, and the gutter is never addressable.
- The native gutter is measurement-only; a shipped build defaults to `arrow`.
- Prompt and README examples gain the `12→` gutter; prompt prose stays width-neutral (`{{HASH_LEN}}`).