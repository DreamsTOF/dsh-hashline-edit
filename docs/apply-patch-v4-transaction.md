# apply_patch v4 — transaction and lifecycle layer (A3)

Status: implemented on `feat/ap4-transaction` (2026-11-04).

Source of truth: `docs/edit-plugin-merge/apply-patch-v4-spec.md`, §6 and §9 step 4.
The frozen seams are `src/apply-patch/types.ts` and `docs/apply-patch-v4-internals.md`.

## What this lane adds

- `src/fs-lifecycle.ts` — namespace primitives only: `pathKind`, `mkdirp`, `removeFile`,
  `renameFile`, `missingAncestorDirs`, `pruneEmptyDirs`. Every entry point goes through
  `resolveTarget`, the same symlink-resolving boundary every read/write already uses. File
  contents still go through `writeAtomic`; this module never writes content.
- `src/apply-patch/lifecycle.ts` — maps a `PlannedFile` onto the engine's `ProcessedEditFile`
  member shape: baseline-coordinate splice, engine lifecycle action, result anchors derived under
  the COMMITTED path (anchors are file-scoped, so a move re-derives at the destination).
- `src/apply-patch/commit.ts` — one `commitTransaction` call for the whole plan.
- `src/mutation-engine/pipeline.ts` — `runCorrelatedTransaction` extended with lifecycle
  members and exported as the narrow, visibility-only `commitTransaction`.
- `src/undo-store.ts` / `src/edit-undo.ts` — additive undo-row schema and a lifecycle-aware
  correlated undo executor.
- `src/cut-repair.ts` — the next-run repair oracle understands add/delete/move rows.
- `src/apply-patch/tool.ts` — parse → plan → commit → render, with injectable seams for the
  transaction lane's tests; rejections throw the shared envelope (never an in-band isError).

## The one-transaction shape

Every apply_patch call commits through the existing correlated skeleton (the same one the
foreign-cut path uses):

1. durable raw pre-images for every written member;
2. one `file_undo` row per member, all sharing one `transactionId`;
3. the durable `cut_intent` record;
4. deterministic member order (primary first), lifecycle actions included;
5. best-effort byte-identical rollback on failure;
6. intent drop + per-file store commit + new-anchor serve rows.

Lifecycle rows stay edit-shaped: `content` is the pre-image, `resultContent` the post text
(empty for delete), plus the additive columns `lifecycle`, `from_path`, `to_path`, `raw_post`
and `created_dirs`. Existing rows (all NULL) remain ordinary edits.

## Undo

`undo_last_edit` on any member of the batch loads the whole transaction by `transaction_id`.
When any member's lifecycle is not `edit`, `undoLifecycleTransaction` validates every member by
bytes first, writes the revert-direction intent, then:

- **add** → remove the created file and the empty directories the add created;
- **delete** → recreate the file from its raw pre-image;
- **move** → rename back to the pre path, then restore the pre bytes;
- **edit** → the existing restore path.

A partially failed revert completes the remaining members inline; only a completion that is
itself defeated refuses with `E_UNDO_REVERT_FAILED` and leaves rows + intent for next-run repair.

## Recovery report

`commitTransaction` attaches a `TransactionRecoveryReport` to a mid-commit failure:
`{ restored, remaining, uncertain }`. `commitPlan` carries it onto the `ApplyPatchFailure`
(`changedNothing` is true only when `remaining` is empty) and appends it to the failure message.
The crash-window repair path (`repairCutIntents`) understands the same lifecycle rows, so an
interrupted process resolves forward or back without content loss.

## Deliberate choices / deviations

- **Visibility-only export, not a second commit path.** `runCorrelatedTransaction` is exported
  as `commitTransaction`; its body is the one the cut path already owned.
- **`E_PATCH_SYNTAX` / `E_UNIQUE_MATCH` registered here.** The A0 contract deferred registry
  registration; the tool must throw a real `DomainError`, so the two codes (and their arch-test
  fixtures) are registered in this lane. `E_STALE_ANCHOR` is reused unchanged.
- **FileIO extension is optional-method additive.** `dsh/contracts.ts` gains `remove?`,
  `rename?`, `mkdir?`; `LocalFileIO` implements all three. Existing test doubles that only read
  stay valid; a host that mutates through the adapter can require them.
- **Pure move never re-serializes.** The pipeline skips the destination write when the text is
  unchanged; the raw bytes travel with the OS rename and `raw_post` records those bytes so undo's
  byte oracle stays exact for mixed line endings.
