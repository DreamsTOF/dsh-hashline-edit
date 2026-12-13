# ADR-0020 — Configurable Anchor Width (3 or 4), Baked at Build Time

Date: 2026-11-06

## Status

Accepted — amends the fixed-4-char statement of [ADR-0002](0002-tokenizer-stable-4-character-anchors-canon-v3.md) (the width is now a build-time setting); the derivation, canon and generation rules of ADR-0002/ADR-0031 stand. Amended by [ADR-0034](0034-line-number-gutter-and-two-token-codebook.md): at width 3 the usable space is now 157,943 (the DeepSeek-V4.1 two-token codebook) and the width-3 generation is 3; width 4 is unchanged.

> **Amended by:** [ADR-0036](0036-bare-only-served-rows-and-remove-graph-diagnostics.md) — the width-3 usable space is the full `62^3 = 238,328` again (no codebook, no digit subtraction), and the anchor generations are now 6 at width 4 and 5 at width 3

## Context

ADR-0002 / the historical widen record chose 4-char anchors over 3-char on the claim that 4-char mixed-case anchors tokenize as **exactly 3 tokens ~99%+**, while 3-char anchors fragment. That claim rests on published literature (TokDrift, arXiv:2510.14972), not a project harness.

Re-measured against the real DeepSeek-V4.1-Flash tokenizer (the tokenizer of the model this plugin targets), over the uniform base62 population (reserved all-digit spellings excluded; 3-char enumerated exhaustively, 4-char sampled at 1,000,000, served-row context `{anchor}│ …`):

| width | 1 tok | 2 tok | 3 tok | 4 tok | mean tokens | cross-context same count |
| --- | --- | --- | --- | --- | --- | --- |
| 3 | 1.66% | 66.55% | 31.79% | — | 2.30 | 93.0% |
| 4 | 0.03% | 19.49% | 62.42% | 18.07% | 2.99 | 91.7% |

The 4-char "~99% exactly 3 tokens" does **not** reproduce (only 62.4%); 3-char is *more* concentrated (66.6% at the 2-token mode) and consumes ~0.7 fewer tokens per served line. The 4-char advantage is not established on the target tokenizer, and tokenizer behaviour can change between model generations — so the width should not be frozen into the source.

## Decision

1. **Width is a build-time setting, inlined into the artifact.** `PI_BETTER_EDIT_ANCHOR_WIDTH` (values `3` or `4`) is read by `scripts/build-dsh.mjs` (default `4`) and passed to esbuild as `define: __ANCHOR_WIDTH__`; `src/hashline/alphabet.ts` resolves `HASH_LEN` from that define and never reads the environment in a shipped bundle. A 3-char build is fully 3-char at runtime with no environment dependency.
2. **`HASH_LEN` stays the single owner.** Every shape, regex, bitset, stride and capacity constant still derives from `HASH_LEN`; `alphabet.ts` remains a zero-import leaf (the define is a `declare const`, not an import). A dev/test import with no build define falls back to `resolveAnchorWidth(process.env)` (default 4), so tests need no build step.
3. **Generation is keyed to the width.** `anchorGenerationFor(width)` maps 4 → 1 (the historical persisted generation, so existing stores keep their anchors), 3 → 2, and any future width → `100 + width`. Switching the build width is therefore a hard generation miss (served rows are re-read), never a cross-width hit.
4. **Prompt prose is width-neutral.** Shipped prompt files carry `{{HASH_LEN}}` tokens resolved at load by the baked `HASH_LEN`, so a 3-char build exposes 3-char text through every surface (`read`, `apply_patch`, undo, guidance sections). No prompt file hardcodes a width digit.
5. **Capacity.** At width 3 the usable space is `62^3 − 10^3 = 237,328`, still above `SERVED_MAX_LINES` (200,000), so the admission budget is unchanged. *(Superseded by [ADR-0034](0034-line-number-gutter-and-two-token-codebook.md): at width 3 the two-token codebook reduces usable space to 157,943, below `SERVED_MAX_LINES`; [ADR-0036](0036-bare-only-served-rows-and-remove-graph-diagnostics.md) has since restored the full `62^3 = 238,328`.)*

## Considered Options

- **Runtime environment variable read at module load** — rejected: a built plugin would then depend on the host process setting the variable, and a 3-char build could silently serve 4-char defaults when it was not set ("runtime surprise"). Baking removes that failure mode.
- **Freeze the width at 4 (ADR-0002 status quo)** — rejected: the tokenizer rationale does not hold on the target model, and a future tokenizer may prefer another width.
- **Settings-file key** — rejected: `alphabet.ts` must stay a zero-import leaf, and every constant derives at module load, so the width cannot come from the cwd-scoped settings ladder.
- **Full 3-char default** — not adopted here; the default stays 4 so the existing persisted contract and shipped docs are unchanged. A 3-char release is one build flag (`PI_BETTER_EDIT_ANCHOR_WIDTH=3`).

## Consequences

- `PI_BETTER_EDIT_ANCHOR_WIDTH=3 pnpm run build` / `pnpm pack` yields a fully 3-char artifact; unset yields the 4-char default.
- Width 4 stores are untouched (generation 1); a width-3 build re-derives every anchor (generation 2, now 5 per [ADR-0036](0036-bare-only-served-rows-and-remove-graph-diagnostics.md), which also moved width 4 to 6).
- Prompt files are width-neutral; `src/prompts.ts` resolves `{{HASH_LEN}}` from the baked width.
- Measurement basis: `tokenizers 0.23.3`, `deepseek-ai/DeepSeek-V4.1-Flash` `tokenizer.json` (vocab 129,280); V4-Flash / V3 / V2 give identical anchor-subspace results. Sample scripts were throwaway (not shipped).
