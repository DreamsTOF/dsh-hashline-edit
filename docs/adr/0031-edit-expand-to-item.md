# ADR-0031 — `expand: "item"`: Single-Anchor Whole-Item Replacement

Date: 2026-11-23

## Status

Accepted

## Context

Replacing a function, method or class is the most common structural edit, and the range contract makes
the model spell out both ends. That forces the model to reproduce, byte-exactly, a doc comment and a
closing brace it may have seen only as `... [N lines untouched] ...` in a collapsed read — the classic
"rewrote the function, forgot the `/** */` above it" and "left the old closing brace behind" mistakes.
The AST already knows the item's true extent: the read path resolves and decorates exactly these spans
(`src/read-expansion/`: `findEnclosingScope`, per-language decoration, leading doc-comment attachment).
The edit path should reuse that knowledge instead of asking the model to restate it.

## Decision

An `edit` item gains an optional `expand: "item"` modifier. It names only `anchor_from`; `anchor_to` is
refused with `E_BAD_PAYLOAD` because the AST decides the end, and only an in-place `text` payload is
accepted (`text_ref`/`after`/`before`/non-in-place `at` are refused).

Resolution: find the innermost syntax item whose span contains `anchor_from`'s line and replace that
whole span — leading doc comment, attributes/decorators and the matching closing brace included. The
provider is the shipped Tree-sitter machinery (`grammar-runtime`, `span-expansion`, `span-kind`, the
per-language decoration tables): the shipped grammars are rust, typescript, tsx, vue, python, go and
java. A non-code file, an unavailable grammar, or an anchor outside any item refuses with the new
`E_EXPAND_UNAVAILABLE` code (one reason clause per cause) and writes nothing.

Two authorities are kept separate and neither is inferred:

- the named anchor is still a served, live anchor, resolved through the same lease seam a range edit
  uses (`resolveLeasedEdit`), so an unserved or retired anchor rejects with the standard
  reject-and-serve diagnostic;
- the expanded start..end is the explicit authorization to replace the interior lines the model has not
  seen; it is computed from the current working buffer, and the replacement is spliced with the edit
  path's own line-list serializer (`serializeLineList`) so EOF and trailing-newline conventions are
  shared, not copied.

Served-anchor licensing, undo/snapshot coverage, the served-hash-echo gate and the honest diff all
remain: the snapshot covers the whole file, `genDiff` renders the expanded range, and the post-write
commit serves fresh anchors for the changed lines like any other edit.

An expanded item must be the only item in its call (refused otherwise): a second item would require
remapping a computed, possibly never-served range through the earlier item's delta, which the engine
deliberately does not model for unserved lines.

## Consequences

- "Replace this function" is one anchor; the model never restates a doc comment or a closing brace, and
  the diff shows exactly the node that was replaced (doc comment included).
- The interior authorization is explicit and narrow: the model asked to replace the item, so unserved
  interior lines are covered, while the licensing anchor keeps its fail-closed lease check.
- New code `E_EXPAND_UNAVAILABLE` (fact-only, no `Options:` block per ADR-0047) distinguishes "this
  file/language/anchor cannot be expanded" from a payload error the model should fix by resending.
- The single-item constraint is a documented limitation, not a guess: batched expansions are refused
  rather than applied at stale coordinates.
- Reusing `enclosingSpan` means an expansion is only as good as the grammar; a parse error inside the
  file declines the expansion (fail closed) instead of splicing a guessed range.
