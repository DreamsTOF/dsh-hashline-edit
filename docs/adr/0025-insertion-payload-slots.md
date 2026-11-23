# ADR-0025 — Insertion Payload Slots: `after` and `before`

Date: 2026-11-23

## Status

Accepted

## Context

A pure insertion into an existing file is the most common edit after a replacement: add a field to an
object, a statement to a block, a case to a switch. The range contract already supports it — `at:
"before"`/`"after"` with a `text` payload, spliced at the zero-width boundary of a single-line target
(`src/hashline/apply.ts`, `insertionSpan`) — but the spelling asks the model to hold two facts at
once: a placement `at` and a payload `text`, where the payload must NOT restate the anchor line. The
anchor line is precisely what the model just read, so the shape invites the classic failure of
repeating it: the "insert" becomes a replacement that duplicates a line.

## Decision

An item may carry its insertion content AS the payload, in a slot that names the placement:

```json
{ "anchor_from": "aB3", "after": "  // inserted below aB3" }
{ "anchor_from": "aB3", "before": "}" }
```

`after`/`before` are two more payload slots in the existing finite key-set gate
(`src/payload-contract.ts`), normalized to the same `DesiredContent` arm
`{ kind: "insert"; side; text }` that `at` + `text` already produced, so the engine sees ONE insertion
vocabulary and `parseEdits` keeps its exhaustive switch.

The rules are deliberately the same as the tuple they replace:

- an item carries exactly one payload — `text`, `text_ref`, `after`, or `before`;
- the resolved target is single-line (an insertion has no inside), and `anchor_to` may still name it
  when the model prefers to spell the range out;
- the inserted text is bare file content, never served rows, never a restatement of the anchor line;
- an empty string is refused — a slot that carries no line is a mistake, not a delete.

The old `at` + `text` spelling is unchanged and still validates: recorded transcripts keep replaying.

## Consequences

- The model states placement and content once, in one slot, so the duplicated-anchor-line mistake
  loses its most inviting shape.
- `at` remains for the shapes only it can express: an in-place rewrite, and a `text_ref` insertion
  that moves served bytes rather than literal text.
- The key-set gate grew four shapes (`anchor_from` + one slot, with or without `anchor_to`); the
  refusal for two payloads still leads with the classic `both "text" and "text_ref"` phrasing so
  existing contract tests and model-facing errors stay stable.
