# apply_patch v4 — internals and shared contracts

Status: **A0 contract freeze** (2026-11-04). The modules documented here are
stubs with complete TypeScript signatures; this document fixes the vocabulary
and the seams so the grammar, resolution, transaction and surface lanes can be
implemented in parallel without re-negotiating interfaces.

Source of truth for behaviour: `docs/edit-plugin-merge/apply-patch-v4-spec.md`
(repository `C:\Users\dream\dsh-pulgn\docs\edit-plugin-merge\apply-patch-v4-spec.md`).

## 1. What this feature is

`edit` retires. `apply_patch` becomes the only mutation entry point:

```text
name:        apply_patch
parameters:  { input: string }  + host-appended sandbox_permissions / justification
```

The payload is one Codex patch string with two extensions:

- **fragment mode** — `@@` / `@@ <context>` plus ` `/`-`/`+` body lines; content
  match, no prior read required;
- **identity mode** — `@@<a>` / `@@<a>-<b>`; 4-char anchors from the served
  `(session, file, anchor)` set, no old text written at all.

File lifecycle (`*** Add File:`, `*** Delete File:`, `*** Move to:`) and
Copy/Cut references ride the **same transaction and the same undo record set**
as text changes.

The engine stays: content-addressed line identity (canon v3, 4-char anchors),
served leases/session scope, MVCC + WAL commit, undo store, snapshots, drift,
reject-and-serve, post-diff anchor serving and the existing `read`. The new
layer is a parser, a resolver, a planner, a transaction adapter and a renderer.

## 2. Module map

```text
src/apply-patch/
  types.ts     shared vocabulary: patch AST, plan IR, result/error types
  grammar.ts   pure parser: string -> PatchDocument | PatchProblem[]
  resolve.ts   pure resolution: AST hunk + FileBaseline -> planned ranges
  plan.ts      orchestrates load -> resolve -> PatchPlan (read-only)
  commit.ts    maps PatchPlan onto the existing correlated transaction
  render.ts    PatchPlan outcome -> model-facing { content, details }
  tool.ts      the use case: parse -> plan -> commit -> render
```

Downstream host wiring (not in this stub set):

```text
dsh/tools/apply-patch.ts   dsh adapter (mirrors dsh/tools/edit.ts):
                           sandbox resolve/mapError, announce/publish writes,
                           metrics, DshToolError, HASHLINE_RESULT_OUTPUT
dsh/index.ts               register apply_patch, deregister edit
prompts/apply-patch.md     guidance (description + injected rules)
```

Dependency direction is one-way:

```text
tool.ts -> grammar.ts, plan.ts, commit.ts, render.ts
plan.ts -> resolve.ts, types.ts, file-content / served-session ports
commit.ts -> types.ts, mutation-engine transaction skeleton, edit-undo, fs-write
resolve.ts -> types.ts only (pure)
grammar.ts -> types.ts only (pure)
render.ts -> types.ts only (pure)
```

## 3. Data flow

```text
input: string
  │
  ├─ grammar.parseApplyPatch(input)            pure, collects ALL syntax problems
  │     -> PatchDocument | PatchProblem[]      every problem has patchLine + code
  │
  ├─ plan.planApplyPatch(document, opts)       read-only I/O: baselines + served rows
  │     -> PatchPlan | PatchProblem[]          all resolution problems, one call
  │
  ├─ commit.commitPlan(plan, opts)             the only writer: one transaction
  │     -> CommittedFile[] (with new anchors) | ApplyPatchFailure
  │
  └─ render.renderApplyPatchResult(result)     pure formatting
        -> { content, details }                model-facing envelope
```

**The plan is complete before any byte is written.** Every check in spec §6
(syntax, served anchors, unique match, overlap, path, lifecycle target) belongs
to grammar or plan; `commit` only publishes pre-validated members. A rejection
therefore leaves the disk byte-identical and can be rendered from the plan-time
baselines.

**All hunks resolve against the pre-call baseline** (spec §5.1), never chained
output. The plan is the single place that knows baseline coordinates; a
mutation's line numbers never shift another mutation's meaning.

## 4. Grammar → AST

| Patch construct | AST node | Notes |
| --- | --- | --- |
| `*** Begin Patch` / `*** End Patch` | `PatchDocument` | exactly one pair; trailing text after End is syntax error |
| `*** Add File: <path>` | `AddFileOp` | every following line must start with `+`; content excludes the marker |
| `*** Delete File: <path>` | `DeleteFileOp` | no body |
| `*** Update File: <path>` | `UpdateFileOp` | zero or more hunks |
| `*** Move to: <path>` | `MoveDirective` | only directly after the update header, before the first hunk |
| `@@` | `HunkAddress {kind:"start"}` | fragment window starts at line 1 |
| `@@ <one context line>` | `HunkAddress {kind:"context", text}` | window starts after that line's unique hit |
| `@@<a>` | `IdentityHunk {span:{from:a,to:a}}` | identity mode |
| `@@<a>-<b>` | `IdentityHunk {span:{from:a,to:b}}` | closed range, `a` not after `b` |
| ` ` / `-` / `+` body | `FragmentLine[]` | at least one line; ` ` and `-` form `oldLines` |
| `*** Copy From: <path> <a>-<b>` | `ReferenceHunk {source.mode:"copy"}` | no body lines |
| `*** Cut From: <path> <a>-<b>` | `ReferenceHunk {source.mode:"cut"}` | no body lines; source deletion joins the transaction |
| `*** End of File` | `FragmentHunk.endOfFile` | tail-pinned match; only ends a fragment hunk |

**The `@@` space rule** (zero ambiguity, spec §4): `@@` followed by a space is
Codex's context anchor line; `@@` followed *directly* by four anchor characters
is identity mode. `@@xxx` is not legal official syntax, so the extension cannot
collide with a real Codex patch. Both forms may appear in one patch.

**Body rules** (rejected at admission with the patch line):

| Addressing | Allowed body |
| --- | --- |
| fragment | ` ` / `-` / `+`, at least one line |
| identity | `+` only; empty body = delete the span |
| reference | no body lines at all |

**Paths**: workspace-relative or workspace-absolute *inside the workspace*.
`..`, any path segment `.git`, and any symlink/junction ancestor are rejected.
The plan resolves the nearest existing ancestor of every target (including a
non-existent Add/Move destination) and compares its realpath with
`realpath(cwd)`; `fs-lifecycle.mkdirp` and `renameFile` re-assert the same
boundary before touching the namespace. Two spellings of one resolved path are
one member (the plan keys on the resolved absolute path).

## 5. Resolution rules

### 5.1 Fragment mode

- `oldLines` = the hunk's ` ` + `-` body lines, in order. It must match
  **exactly one** contiguous place inside the hunk's window, **byte-exact** (no
  whitespace/Unicode/newline normalization).
- The window starts at line 1 for bare `@@`, or directly after the unique hit
  of the `@@ <context>` line. Each subsequent hunk's window starts after the
  previous hunk's resolved end (monotonic right shift).
- Zero hits and multiple hits both reject. The rejection carries the candidate
  rows (line number, anchor, text) so the retry needs no `read`.
- A hunk with only `+` lines inserts at the window position (zero-width range).
- `*** End of File` restricts the candidate set to matches ending at the last
  line of the file (spec's tail-pinned semantics).

### 5.2 Identity mode

- `from` and `to` must both belong to the served set for this exact
  `(session, file)`; `to` must not precede `from` in file order.
- A missing, retired, or foreign anchor rejects with `E_STALE_ANCHOR`; the
  message distinguishes never served for this file, a dead line identity, and an
  anchor served only for another file. Every such rejection serves the file's
  current rows.
- The lines inside the span are **not content-verified before commit** (spec
  §5.4): identity is the authority, which is exactly the point of the mode.
- Empty body deletes the span; `+` lines replace it.

### 5.3 References

- The source span's anchors must be served **for the file named on the Copy/Cut
  line**; a foreign or stale anchor rejects with the source file's current rows.
- A `copy` reads the source baseline (read-only member).
- A `cut` plans the source span deletion as a first-class mutation of the source
  file in the same transaction (the engine already models this as a
  `ForeignCutRecord`; see §6.4).
- The destination position comes from the reference hunk's own addressing
  (`@@` / `@@ <context>` / `@@<a>` / `@@<a>-<b>`, see §8 open question).

### 5.4 Overlap

Within one target file, any two mutations whose target ranges intersect reject
the whole call (`E_BATCH_ABORT` shape, both patch lines named). The one
exception: multiple zero-width insertions at the same point are ordered by
submission (spec §5.6 says intersect; a pure insertion mutates no line, so it
cannot intersect). Lifecycle targets participate: `Add File` on an existing
path and `Move to` on an existing destination reject; a move's destination may
not be written by another member of the same patch.

## 6. Plan IR and the transaction seam

### 6.1 `FileBaseline`

Every member carries the file state at call time:

```ts
interface FileBaseline {
  path: string;            // as written in the patch (display identity)
  absolutePath: string;    // resolved identity the engine reads/writes
  text: string;            // LF-normalized; "" for Add File
  hashes: readonly string[]; // anchors parallel to split lines; [] for Add File
  bom: string;             // preserved byte-order mark
  ending: LineEnding;      // preserved line ending
  exists: boolean;         // false only for Add File
}
```

The baseline is loaded once per resolved path; Copy/Cut reads the **source**
baseline, never the target's mutated output.

### 6.2 Mutations and the insertion convention

`PlannedMutation.range` is an inclusive 1-based `LineRange`. A zero-width
insertion uses the engine's inverted convention: `startLine = point + 1`,
`endLine = point` (insert after line `point`; point 0 = start of file). This
matches `ResolvedRange` in `src/served-session/serve-render.ts`, so drift
bookkeeping and the working-buffer splice need no translation.

### 6.3 Lifecycle members

`PlannedFile.lifecycle` is one of:

```ts
{ kind: "keep" }
{ kind: "add" }                                       // baseline.exists === false
{ kind: "delete" }                                    // baseline bytes are the pre-image
{ kind: "move"; to: string; toAbsolutePath: string }  // pure rename + optional content edit
```

Commit maps each member onto the existing `ProcessedEditFile` shape:

| lifecycle | pre-image | committed bytes | undo action |
| --- | --- | --- | --- |
| keep | file bytes | `bom + restoreEndings(result, ending)` | rewrite pre-image (existing) |
| add | absent | new bytes (LF, no BOM) | remove the created file |
| delete | file bytes | no file | recreate the file from the pre-image |
| move | file bytes at `path` | same bytes (or edited bytes) at `to` | move back and rewrite pre-image |

These four actions go into **one** `file_undo` row set sharing one
`transactionId`, exactly like the existing foreign-cut transaction, so
`undo_last_edit` reverts the whole batch in one call. This requires extending
the undo record vocabulary (a new lifecycle/action field and an explicit "no
result content" state for deletes); see §7.

### 6.4 Commit skeleton reuse

The existing correlated transaction lives in
`src/mutation-engine/pipeline.ts` (`runCorrelatedTransaction`,
`runCutTransaction`, `applyMultiFile`). It already implements, in order:

1. durable pre-images for every written file (`readBytes`),
2. correlated undo rows with one `transactionId` (`saveUndo`),
3. the durable intent record (`saveCutIntent`),
4. deterministic member order, primary first (`writeAtomic`),
5. byte-identical rollback of every written member on failure,
6. intent drop + per-file store commit (`finishCommittedFile`) + one response.

The apply-patch commit adapter must reuse this skeleton rather than reimplement
it. Two integration facts the transaction lane must handle:

- **Visibility**: `runCorrelatedTransaction` is module-private today. The
  transaction lane should extract it (or export a narrow
  `commitTransaction(members)` wrapper) as a *visibility-only* refactor; no
  engine semantics change. If the lane prefers not to touch
  `mutation-engine`, `commit.ts` must own the same sequence using the exported
  primitives (`saveUndo`, `saveCutIntent/dropCutIntent`, `writeAtomic`,
  `withSortedMutationQueues`) — never a second, weaker commit path.
- **Member shape**: `ProcessedEditFile` has no lifecycle field. Extend the
  internal member type with `lifecycle: LifecyclePlan` (or wrap it in a
  `TransactionMember` union) and teach the skeleton's pre-image/rename/rollback
  steps the three lifecycle actions. `finishCommittedFile` still owns the
  post-write store commit and the new-anchor serve rows.

For fragment-mode text changes, `applyResolvedEdit` is the bridge to the
hashline core: synthesize an `HEdit` from the baseline anchors at the mutation
boundary (`hashes[start-1]`, `hashes[end-1]`, `content_lines = lines`,
`placement` for insertions), then call `applyEdit(content, edit, signal,
baseline.hashes)` with **no** verification context — the library-level
content-anchor path. Its output plus `lineHashes(...)` yields the new
`ProcessedEditFile.result/resultHashes/resultLineIds`. Identity-mode and
reference-mode mutations already map onto `HEdit`/`text_ref` and may reuse the
existing `runMutations` path.

### 6.5 New-anchor serving

On success the response carries the changed lines' new anchors, per file — never
the whole file. The commit adapter projects the replaced/added lines from
`genDiff`, applies `SERVED_ROWS_CAP`, and appends an explicit
`[... N more — use windows: [{ offset: X }]]` continuation when a changed set
is larger than one page; `render.ts` formats the rows as `HASH│content`. The
second call uses those anchors directly — no `read` in between. The store-side
lease write still records every result line, so unchanged rows stay addressable
after a later read.

## 7. Undo and lifecycle — required schema addition

Current `UndoRecord` (`src/undo-store.ts`) is an edit-shaped row:
`content` (pre) + `resultContent` (post) + hashes + `transactionId` +
optional `rawPre`. It cannot express "the file did not exist before" or "the
file does not exist after" without lying with empty strings.

Interface decision (to be implemented by the transaction lane):

```ts
type UndoLifecycle = "edit" | "add" | "delete" | "move";

interface UndoRecord {
  // ...existing fields...
  lifecycle?: UndoLifecycle | null; // absent/null = "edit" (back-compatible)
  fromPath?: string | null;         // move: the pre-transaction path
  toPath?: string | null;           // move: the committed path
  resultContent?: string | null;    // delete: null (no post bytes)
}
```

The undo executor (`executeUndoLastEdit`) dispatches on `lifecycle`:
`add` removes the created path, `delete` recreates it from `content`,
`move` renames back and restores the pre bytes, `edit` keeps today's behaviour.
A transaction-tagged row still reverts every member of the transaction or fails
closed (`E_UNDO_REVERT_FAILED`). This is additive: existing rows without the
field remain ordinary edits.

## 8. Open questions and deviations (raise before implementation)

1. **Copy/Cut destination addressing.** Spec §5.5 says "目的位置由本 hunk 的寻址
   决定" but §4 does not spell out which addressing line must precede a
   `*** Copy From:`/`*** Cut From:` hunk. The contract chosen here is:
   `ReferenceHunk.address` carries the hunk's own `@@…` line (one of the four
   forms) and the planner derives the destination from it. If the product
   intent is "always replace the span named by `@@<a>-<b>`", the grammar lane
   should restrict reference hunks to identity addressing; if bare `@@`
   means insert at the window start, the resolver must say so explicitly.
2. **Error-code set.** Spec §7 asks for three new codes
   (`E_PATCH_SYNTAX`, `E_UNIQUE_MATCH`, `E_STALE_ANCHOR`), but
   `E_STALE_ANCHOR` already exists in `src/domain-errors.ts` and is used by the
   current edit path. The contract therefore adds only the two genuinely new
   codes and reuses the existing `E_STALE_ANCHOR` payload shape. The registry
   lane must extend `DomainErrorCode`, `ErrorPayloadMap`, `ERROR_REGISTRY`,
   and the arch test's `LIVE_CODES`/`EXAMPLES` together.
3. **Engine visibility.** `runCorrelatedTransaction` is private; §6.4 records
   the two acceptable integration options (visibility-only extract vs exported
   primitives). Decide in the transaction lane and record the choice in the ADR.
4. **`*** End of File` and trailing newlines.** Baseline `text` is LF-normalized
   and `splitLines` drops the final empty segment; the grammar lane must define
   whether an EOF-pinned hunk matches before or after the final newline, and
   pin it with tests (official apply_patch always terminates an added file with
   LF).
5. **Same-path aliases.** Two patch entries naming one file through different
   spellings (`./a.ts` vs `a.ts`, case differences on Windows) must fold into
   one member or reject; `plan.ts` keys on the resolved absolute path and will
   reject a duplicate member until the merge policy is decided.

## 9. Compatibility notes

- Host target is DSH **0.2.2-alpha.3** (web profile only; the desktop install
  is untouched). `@deepseek-ai/cordis` must be **4.0.6-alpha.2** — the
  0.2.2-alpha.3 packages declare `~4.0.6-alpha.2` as a peer; the old
  `^4.0.5` produces a peer warning.
- `read` keeps its output contract unchanged. `edit`, its wire payload, its
  production use case and its prompt files are removed; `src/edit-tool.ts` and
  `src/payload-contract.ts` were deleted in A9. The only retained edit code is the
  captain-approved TEST-ONLY seam `test/support/dsh-edit-tool.ts` (never imported by
  production `src/` or `dsh/`).

## 10. Verification expectations for downstream lanes

- `grammar.ts`: every construct in §4 has a positive test; every illegal
  combination rejects with its patch line.
- `resolve.ts`: four mandatory rejection cases — two candidate matches served,
  never-served anchor served, overlap rejected, byte-exact mismatch rejected.
- `commit.ts`: mid-batch failure leaves every member byte-identical; undo
  reverts every member; a failed move leaves no half state.
- `render.ts`: success carries new anchors; a second call using them succeeds
  without `read`; rejection carries all problems plus current rows.
