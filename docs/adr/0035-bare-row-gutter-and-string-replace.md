# ADR-0035 — Bare Row Gutter (Full Base62) and String-Replacement Edit Items

Date: 2026-12-02

## Status

Accepted — extends [ADR-0034](0034-line-number-gutter-and-two-token-codebook.md) (the line-number gutter and the width-3 two-token codebook) and [ADR-0020](0020-configurable-anchor-width-3-4.md) (build-time width). Introduces the `bare` row mode and the native `str_replace`-style edit item.

> **Amended by:** [ADR-0036](0036-bare-only-served-rows-and-remove-graph-diagnostics.md) — the `rowGutter` switch, the `PI_BETTER_EDIT_ROW_GUTTER` variable and the arrow/native modes are removed — bare is the only row shape — while the string-replacement edit item stands

## Context

ADR-0034 gave every served row a display-only line-number gutter and reserved, at width 3, the 157,943 base62 spellings whose DeepSeek-V4.1 tokenization is exactly two tokens; at width 4 it reserved the all-digit sub-cube (a pure-number anchor is confusable with a line number). Both reservations exist only to keep an anchor legible next to a line number.

Some deployments do not want line numbers at all: the gutter costs tokens on every row and the model can navigate by anchors alone. With no line number on a row, the reason for the codebook and the digit reservation disappears, and the full `62^N` base62 space becomes usable.

Separately, the anchored `edit` tool requires the model to hold a served anchor for every change. When anchors are unavailable or awkward (a value the model can quote as text but has not just read), a native `str_replace`-style exact-text match is a useful fallback, as long as the anchor path stays the default.

## Decision

1. **`rowGutter` is a three-value switch**, replacing the `nativeGutter` boolean: `arrow` (default, `12→`), `native` (`12: `), `bare` (no gutter — bare `HASH│content`). The env override `PI_BETTER_EDIT_ROW_GUTTER` accepts all three; an unknown value is rejected.
2. **`bare` draws from the full base62 space.** `buildReservedBits` returns an empty reservation in `bare` mode, so neither the width-3 two-token codebook nor the width-4 all-digit sub-cube is reserved and `USABLE_HASH_SPACE = 62^N`. `lineGutter`/`rangeGutter` return `""`, so every renderer that funnels through them (served rows, folded rows, shell/grep/rg views, diagnostics/codegraph source) emits bare rows without per-renderer changes.
3. **Each (width, mode) gets its own anchor generation.** `anchorGenerationFor` maps width 4 → arrow `1`, bare `6`; width 3 → arrow `3`, native `4`, bare `5`; any other width → `100 + width` in arrow/native and `200 + width` in bare. A mode switch is therefore a hard store miss (served rows are re-read), never a cross-mode hit.
4. **`edit` items may target by exact text.** An item may carry `{ old_string, new_string }` instead of `anchor_from`/`anchor_to` + payload. The engine matches `old_string` against the current working buffer; exactly one occurrence is required (zero/multiple refuse with `E_UNIQUE_MATCH`, nothing written); the match is replaced character-for-character (partial-line supported), and hashes are recomputed with the same stable remap the anchor path uses. A call may mix anchor items and string items — each item is one or the other, applied in order to the evolving buffer, so line shifts from earlier items are handled by the same `line_id` rebase the anchor path already relies on.

## Consequences

- A `bare` build re-derives every anchor once (new generation); arrow/native stores are untouched.
- `USABLE_HASH_SPACE` in `bare` equals `62^N` — at width 3 that is 238,328 (above `SERVED_MAX_LINES` = 200,000), at width 4 it is 14,776,336.
- String-replacement items bypass the anchor lease: the exact-text match is the safety. They participate in the same batch commit, drift scan, undo row and served-row refresh, so a mixed call stays one atomic transaction.
- Prompt prose stays width/mode-neutral; the `{{GUTTER}}` placeholder resolves to `""` in `bare`.
