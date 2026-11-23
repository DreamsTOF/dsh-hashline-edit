# ADR-0030 — Auto Relative Indentation for Edit Payloads (`indent: "auto"`)

Date: 2026-11-23

## Status

Accepted

## Context

The edit wire takes bare file content: the model writes the replacement lines exactly as they should
land on disk. That works at column 0, but a replacement inside a nested block must reproduce the
anchor line's indentation column-for-column. A model cannot count columns from a served `HASH│content`
row reliably (a tab is invisible, the anchor prefix shifts the eye, and the row's own leading marker is
not file content), so nested multi-line replacements arrive either flush-left (wrong depth) or
re-indented by guesswork that changes the relative structure. The failure is silent: the write succeeds
and the file's indentation drifts.

## Decision

An `edit` item gains an optional `indent` field with two spellings, `"as-is"` (the default) and
`"auto"`:

```json
{ "anchor_from": "aB3", "text": "first();\nsecond();", "indent": "auto" }
```

`indent: "auto"` computes a base indent — the leading whitespace of the line `anchor_from` names, for
insertion slots the anchor line's indent too — then strips the longest common leading-whitespace literal
prefix shared by the payload's non-blank lines and prefixes every non-blank line with the base indent.
The transform is literal: a tab stays a tab, a space stays a space, no width is assumed, and a blank or
whitespace-only line is left exactly as written (never padded). A payload that already sits at the base
depth is unchanged.

The modifier is refused with `E_BAD_PAYLOAD` where it cannot mean anything: a `text_ref` payload
(copied served bytes are verbatim by contract) and the deletion payload (`"text": ""` has no lines).
The applied indentation is reported through the result's existing notes channel (the warnings block that
already carries noop and never-served messages), naming the anchor's depth, the removed prefix, and how
many lines moved, so the model sees what happened without a re-read.

Implementation is a pure module (`src/mutation-engine/edit-indent.ts`); the pipeline resolves the anchor
line through the same lease seam the apply path uses and rewrites `content_lines` before `applyEdit`
runs, so every gate (served hash echo, verification, noop detection) sees the bytes that will be
written.

## Consequences

- The model states the block's structure, not the document's column arithmetic; nested replacements land
  at the depth the anchor sits at.
- `as-is` stays the default, so nothing changes for a client that does not send `indent` (recorded
  history keeps replaying).
- `text_ref` stays verbatim: auto-indenting copied bytes would silently corrupt a duplicated span.
- A new item modifier widens the model-facing schema (`indent`), a MINOR model-facing change per
  ADR-0003; it does not grow the finite payload key-set gate because the modifier is peeled off and
  validated as its own two-value enum.
