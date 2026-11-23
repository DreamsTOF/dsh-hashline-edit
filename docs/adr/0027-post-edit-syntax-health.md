# ADR-0027 — Post-Edit Syntax Health as an Appended Warning

Date: 2026-11-23

## Status

Accepted

## Context

A hash-anchored range edit can match both anchors, commit, and still be wrong at a boundary: the
replaced range swallows the closing brace of the enclosing block, or leaves one behind. Nothing in
the anchor machinery can see that — anchors identify lines, not structure — so the model only learns
about it on its next read, or when a compiler or test fails a whole round later. That is the most
expensive class of edit defect in this tool, because the repair is cheap and the detection is late.

## Decision

After a successful `edit` commits, the dsh adapter parses the file (`dsh/syntax-health.ts`) and
appends one warning line to the result when — and only when — the edit turned a clean file into a
file with parse errors:

```
[W_SYNTAX] This edit introduced a syntax error near line 12. The file was committed as written. …
```

The signal is narrow by construction:

- **before == after** → silent; a no-op edit changed nothing.
- **before had errors** → silent. A file that arrives broken has no baseline, so a new error cannot
  be attributed to this edit.
- **after is clean** → silent. This seam never reports success.
- **no grammar / no wasm host / parser crash / caller aborted** → silent. A bonus signal must never
  fail a call, so every internal failure is "no signal".
- **path with no grammar** → no read at all, so a lockfile edit pays nothing.

The baseline is read BEFORE the write and re-read after it (`readSyntaxBaseline` →
`syntaxWarningAfterEdit`), because one function cannot straddle the mutation it measures. The warning
is appended to both channels the envelope already exposes (`withWarning`: the model text and
`details.warnings`), so it travels with the result instead of replacing anything.

`apply_patch` is deliberately not covered: it is a trialed hidden surface, and its patches are
line-oriented in a way that makes a whole-file parse a different design question.

## Consequences

- The dominant off-by-one failure becomes self-healing in the same tool call, at a cost of one read
  before and one read plus parse (~1–3 ms) after, only for extensions a grammar covers.
- A "missing closing brace" often surfaces as a MISSING token, which marks ancestors `hasError`
  without producing an `ERROR` node. Reporting only `ERROR` nodes would stay silent on exactly the
  case this seam exists for, so the deepest damaged node's line is the fallback.
- The report names a line, not a diagnosis: it says "re-read around line N" because a false
  precision ("a brace is missing") would be worse than a hint.
