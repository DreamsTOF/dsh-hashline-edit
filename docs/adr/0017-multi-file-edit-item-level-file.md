# ADR-0017. Multi-File Edit: Item-Level `file` over the Correlated Transaction

Date: 2026-11-03

## Status

Accepted

## Context

The `edit` payload hoisted one `file` above the `edits` array, so every call targeted exactly one file (ADR-0003). Multi-file refactors therefore had to be split into several calls: partial states were visible between calls, each call had its own undo record, and a refusal in the second call could leave the first file changed. At the same time the existing foreign-source `cut` already needed a transaction across two files, and its correlated-commit machinery (pre-mirror, undo rows, ordered renames, rollback) was the natural skeleton for any multi-file mutation.

## Decision

An edit item may carry an optional `file` (string, or `null` folded to absent). When present, it overrides the payload's top-level `file` for that item; when absent, the item targets the top-level file. A single call may therefore edit several served files, and the whole call commits as one correlated transaction through the same skeleton the foreign cut uses: pre-mirror every member, write undo rows carrying a transaction id, record the intent, rename members in a deterministic main-file-first order, roll every member back on failure, then commit the per-file store state and return one response. `runCutTransaction` was refactored to call the same skeleton instead of owning a parallel implementation.

The item schema, key-set gate and field validation include `file`; item numbering is global across the call, so a failure reports the offending item with its file. The preview treats a batch as changed when any member changes (a main-file no-op with a changed sibling is still a real change and is never reported as no-op).

### Considered Options

- **A separate `batch_edit` tool** — rejected: model decision friction, a second admission surface, and a second verification path; arity is already expressed by the `edits` array.
- **Keep one file per call and let the model chain calls** — rejected: no atomicity, two undo records for one logical refactor, and a mid-batch refusal leaves a partial state.
- **Treat the whole call as N independent single-file transactions** — rejected: a failure after the first file commits would need a cross-store compensation path, which the correlated skeleton already implements once.
- **Allow a root-level `files` array instead of item-level `file`** — rejected: a foreign-source `text_ref.file` is per item, so a root list cannot describe which item targets which file; item-level is the smallest truthful shape.

## Consequences

- `EDIT_DESCRIPTION` grows from "one file per call" to "one file per call, or one per item `file`" (791 characters, under the 800-character prompt budget); `prompts/edit.md` is byte-identical to it (pinned by the extension prompt test after the integration merge).
- The payload key-set gate accepts `file` in all four item shapes; `file: null` reads as absent, and an empty `file` is refused with `E_BAD_PAYLOAD` naming the field.
- A rollback defeated inside the two-rename window can still leave a repair to the next run (the same caveat as the foreign cut); there is no filesystem-atomicity claim across a crash.
- `README.md`'s edit section, `GLOSSARY.md`'s payload-contract / file / edit-item entries and ADR-0003 were updated with the item-level contract.
