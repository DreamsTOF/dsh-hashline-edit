# ADR-0024 — `anchor_to` Is Optional: One Anchor Means a Single-Line Target

Date: 2026-11-21

## Status

Accepted — amends the "two anchors, one payload, optional placement" item vocabulary of [ADR-0003](0003-tool-payload-contracts-read-and-edit.md) and the finite key-set gate it established; the one-file-per-call rule, the exactly-one-payload rule and the `text_ref` contract all stand.

## Context

Every `edit` item named two inclusive bare anchors, `anchor_from` and `anchor_to`, and the payload contract enforced the pair as a set equality over `{ anchor_from, anchor_to, text | text_ref[, at] }`. For a single-line change — by far the most common edit — that forced the model to copy the SAME three or four characters into both slots (`anchor_from === anchor_to`), and to choose them correctly: a model that grows the range to a neighbouring line silently rewrites that line instead of the one it meant. The repetition is pure overhead on a payload the model retypes constantly, and the failure mode it invites (a widened range) is a wrong write, not a refusal.

Two constraints bound the fix. Recorded history: transcripts store the arguments actually sent, so the two-anchor shape must keep validating — this is an admission relaxation, never a removal (`AGENTS.md`, model-facing surfaces). And the engine vocabulary: `hedit.hash_bounds` is a total `[Anchor, Anchor]` tuple that every consumer (resolution, swap healing, refusal rendering, undo) reads without branching, so the absence of a second bound must not leak inward.

## Decision

We will make `anchor_to` optional on the wire item. An item that names only `anchor_from` targets that single line; the analyzer admits the four shorter key sets (`anchor_from` + `text`/`text_ref`, each with or without `at`), and the normalizer folds an absent `anchor_to` onto `anchor_from` at the one admission boundary, so the engine still receives a closed pair and no internal consumer learns a second shape. An explicit `null` `anchor_to` reads as absent exactly like every other optional slot (the ticket-67 fold). A `text_ref` span always names both bounds, and `anchor_from` is still always required — it is the one anchor every item needs.

### Considered Options

- **Leave the pair required (status quo)** — rejected: it costs every single-line edit a duplicated anchor and invites the widened-range miswrite it cannot detect.
- **Accept a single-anchor tuple shape internally too** — rejected: a second engine vocabulary makes every consumer branch on an absent bound for no gain; one defaulting point at admission keeps the closed pair total.
- **Accept a range string (`"aB3x-cD4y"`) instead of a second field** — rejected: it re-introduces a parser and a second error surface on the model's most common payload, for the same information the existing field already carries.
- **Refuse `anchor_to: null` so absence must be spelled by omission** — rejected: strict structured-output harnesses must spell every property, so a null there would be a call no retry could satisfy (the #67 class).

## Consequences

- A single-line edit is spelled once; the old two-anchor spelling still validates, so every recorded transcript and every existing test call keeps its meaning.
- The served schema, the refusal text, the tool description, the guidance brief and the payload hint all teach the single-anchor form; the `at` placement rule ("single-line resolved target") is unchanged and now reachable without repeating a hash.
- The pinned-removal rule does not apply (nothing was removed); the inverse is pinned instead — a call that omits `anchor_to` must be admitted and must fold to the same line, and a `text_ref` that omits a bound must still be refused.
- Load-bearing assumption: an omitted `anchor_to` always means "the line `anchor_from` names", never "to the end of file" or "to the end of the served block". A future range shorthands must be a new key, not a reinterpretation of this one.
