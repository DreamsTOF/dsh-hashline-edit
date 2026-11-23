# ADR-0029 — Folded Read Mode and Range Rows

Date: 2026-11-23

## Status

Accepted

## Context

Reading a large source file returned every line, so the first thing a session paid for was the body of
a function it only needed to locate. The cost is not the bytes: it is attention. A 400-line file of
eight declarations spends almost all its rows inside items the model is not yet editing, and the
declaration that names the file's shape is one row among four hundred. The read already knows the
file's structure — the read-expansion seam parses it with the language's grammar and its per-language
decoration tables — but only after a window has already been chosen, so structure never shaped what
was shown.

The second cost is the edit that follows. To replace a whole function with the anchored tools the
model needs that function's first and last anchors, which a served page only reveals if the model
paged to the closing brace — the round trip that makes a model read 200 lines to change 3.

## Decision

Ship a third render mode on the dsh `read` tool: `mode: "folded"`. It renders the whole file's
skeleton — one row per retained syntax item, in file order — instead of a window page, and its rows
carry the item's range anchors so a whole item is one anchored target.

**Row shape.** An item row is its own verbatim opening line, with the source line's indentation kept,
prefixed by the item's first anchor and — when the item spans more than one line — its last anchor
joined by `..`: `HASH│line` for a single-line item, `HASH1..HASH2│line` for a multi-line one. The
two anchors are the anchors `serveFileLines` serves and leases for the item's first and last line,
so the range is immediately usable as `anchor_from`/`anchor_to`; nothing new leases anchors. The
row's first anchor is always the line the row shows, so a row never prints a line its range does not
start at.

**An item is the language's decorated scope.** The skeleton walk reuses the enclosing-scope rules and
the per-language `DecorationSpec`, so an item is exactly what a widened read of that block would
serve: wrappers (`export_statement`, `lexical_declaration`) and a leading documentation block are
part of the span, which means the row of a documented declaration opens with its documentation line
and a whole-item replacement owns the documentation too. The alternative — a signature row over a
doc-inclusive range — prints a range whose first line the model never saw, so it was rejected.

**Gap rows.** Lines that fall between retained items — imports, separators, comments, the bodies of
items that a shallower depth did not reveal — collapse into ONE row per contiguous run, carrying that
run's first..last anchors and its exact count: `HASH1..HASH2│… (N lines) …`. A gap row is not a row
the model saw the content of. Its two edge anchors are served (so the run can be deleted or replaced
as a block), its interior is not.

**Depth.** `foldDepth` is a number 1–3, default 1. Depth 1 keeps top-level items; each further value
reveals one more level of members, which keep their own source indentation. Depth is structural, never
a line count. The value is admitted in the tool layer and refused outside 1–3, and a `foldDepth`
without `mode: "folded"` is refused rather than ignored.

**Folded admission is the dsh tool's.** `src/file-content/admission.ts` admits the render modes that
reach `prepareFile` (`served`/`verbatim`); a folded page never does — it renders through the
served-lines seam and writes no `prepareFile` page — so `dsh/tools/read-folded.ts` strips the two
folded fields and hands the rest of the payload to the shared admission. That keeps the pi read's
`RenderMode` union untouched while the folded rules stay fail-closed: a folded read always covers the
whole file, so `offset`, `limit` and `windows` are refused with `E_BAD_PAYLOAD` instead of being
silently dropped.

**Fail open.** A language with no grammar, a grammar that is cold, absent or unavailable, a tree the
grammar flagged as erroneous, and a skeleton whose rows cannot be anchored all render the ordinary
served page with one note row naming the reason. A read that cannot be folded is still a read; an
optional grammar is not a precondition of reading a file, and a row with a guessed anchor is worse
than an unfolded page. An empty file takes the same path, because the served page is what carries the
one anchor an insert needs.

**The header states the elision.** The page header uses the shared `formatPageHeader` grammar with a
`Folded view, N items, M lines elided` label beside the file and its total line count, so how much
was elided and how much of the file that is can be read off one line.

**The seam.** `SpanProvider` gains an optional `skeleton(file)` returning items at their nesting
depth (`SkeletonItem`); the AST provider derives it from the same cached grammar handle and
decoration tables it already uses for `enclosingSpan`, the Markdown/paragraph/data/shell lanes decline
with `no_provider`, and `withQualifiedNames` forwards it untouched. The walk itself lives in
`src/read-expansion/fold-skeleton.ts` so another grammar gains a skeleton by adding a kind table.

## Consequences

- Elided lines are **not served**. A gap row's interior has no lease, so an edit inside an elided run
  is refused until the model reads that range with `offset`/`limit`. This is the safe direction: the
  one disclosure the mode cannot make is "you have seen what you have not".
- The range is authorized. Both anchors of an item row are leased, so `edit` accepts the item's whole
  span without an intermediate read — that is the feature's point, and it is why the rows are built
  from the served seam rather than from the grammar's line numbers.
- Guidance must warn. The mode is documented in `prompts/read-description.md` and taught in
  `prompts/read-guidelines.md`: a range row is a whole-item target, and a `… (N lines) …` row names
  lines that were not shown. No prose surface may present a gap row as content.
- A folded read costs one grammar parse and one serve pass over the file's edge lines. `serveFileLines`
  chunks by the 16-window cap, so a skeleton with many items pays several anchor walks over the file;
  the alternative — one window per item's whole span — would lease thousands of lines the model never
  saw, so the chunked edge-line serve is the deliberate trade.
- The item count in the header is the count of rows shown, not of items in the file; a shallower depth
  therefore reports fewer items and more elided lines, which is what the model needs to decide whether
  to ask again deeper.
- Presentation is unchanged. A folded page offers no `presentation` payload: its rows are a sparse
  skeleton, and the file-card contract is "the lines this page showed, numbered", which a skeleton is
  not. The page reaches a consumer as text.
