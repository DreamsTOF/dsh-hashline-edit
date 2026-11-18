# ADR-0021. One Bundle, Three Live Switches; Retire `undo_last_edit`; Symmetric Briefs; One File per `edit`

Date: 2026-11-11

## Status

Accepted — supersedes [ADR-0017](0017-multi-file-edit-item-level-file.md) in full and amends [ADR-0003](0003-tool-payload-contracts-read-and-edit.md)'s `edit` contract to one target file per call; ADR-0003's `read` contract stands.

## Context

The package's write surface used to be `apply_patch` plus `undo_last_edit`, while the anchored range `edit` existed only behind a test-support seam. `edit` is now production code (`src/edit-tool.ts`, `src/payload-contract.ts`, `dsh/tools/edit.ts`), so the package must choose how the new surface is packaged, what happens to undo, how the model is briefed, and whether `edit` keeps the item-level multi-file shape that ADR-0017 added.

Two constraints shape the answer. First, both mutation tools resolve the same served anchors and share the lease store, mutation queue and engine; running them from one artifact lets the same fixtures exercise every switch combination. Second, the upstream `edit` contract is one target file per call: multiple changes in that file are multiple items, and a `text_ref` may name another served file only as the source of a copy or cut.

## Decision

1. **One bundle, three live switches, one implementation.** The package exports the volatile per-agent switches `read` (default `true`), `applyPatch` (default `true`) and `edit` (default `false`). The two mutation switches form the three supported profiles: apply_patch only, both write tools, or edit only. With both mutation switches off, neither write tool registers and no native-hide layer is installed. Both write tools remain registrations of one bundle over the same served anchors, lease store, mutation queue and engine; the three-state matrix is a configuration of that one implementation, not a separate package or branch.
2. **Retire `undo_last_edit` from the model surface, keep undo records.** The tool, its prompts, its config switch and its client toggle are gone. The core still writes an undo row for every commit, preserving the edit-history and rollback skeleton for recovery; undo is simply not a model-callable tool.
3. **Keep the two mutation briefs symmetric.** Guidance has four sections: `tool:read` (order 1100), `tool:write` (1300), `tool:apply_patch` (1350) and `tool:edit` (1360). `tool:write` registers when either mutation switch is on; `tool:apply_patch` and `tool:edit` follow their own switches. The apply_patch and edit briefs address their own tool only, never name or prefer the other, and use the same served-row and width-neutral anchor vocabulary: `edit` speaks `anchor_from`/`anchor_to` and in-place/copy/cut, while `apply_patch` speaks `@@<anchor>`.
4. **`edit` edits one target file per call.** The payload is `{ file, edits: [...], mode? }`; each item is `{ anchor_from, anchor_to, text | text_ref, at? }`. N changes in the target file are N items in one call. `text_ref.file` may name another served file as the copy/cut source, and a `cut` also retires those source rows, but the call's own target remains one file. The item-level `file` field is removed; the old multi-file item shape is refused with `E_BAD_PAYLOAD`.

### Considered Options

- **Three packages or three release branches (apply_patch, edit, both)** — rejected: each variant would carry a copy of the same engine and host wiring, the three-state matrix could not share one set of fixtures, and a fix to the served-lease or mutation path would have to be replayed three times. A branch-per-profile also makes a switch change a release event instead of a live config change.
- **One enum switch instead of two booleans** — rejected: `applyPatch` and `edit` are independent surfaces with independent guidance and independent registration success; an enum would collapse two truthful switches into one stored value and make the "both" state a special case. It also gives the Plugins page no natural per-tool toggle.
- **Keep `undo_last_edit` as a fourth model tool** — rejected: it would add a fourth switch, a fourth brief and a second recovery vocabulary on top of the retained undo rows; the recovery skeleton stays useful without exposing it to the model.
- **Delete the undo rows along with the tool** — rejected: the rows are the rollback and edit-history substrate for every commit, including correlated cuts; removing them would remove recovery machinery, not just a presentation surface.
- **Keep `undo_last_edit` registered but hidden** — rejected: a hidden model tool is unreachable while still carrying config, prompt and client code; it is dead surface with a maintenance cost.
- **One shared mutation brief that names both tools** — rejected: it would either advertise a disabled tool in a single-tool profile or couple the two switches, defeating the independent briefs.
- **An apply_patch-preferred brief that presents edit as secondary** — rejected: the two profiles are peers; a built-in preference would make the edit-only profile read against its own configuration and would encode a policy the switches do not express.
- **Keep ADR-0017's item-level `file`** — rejected: the production `edit` is the upstream one-file contract, and a per-item target would restore a second multi-file semantic on top of the correlated transaction. A foreign-source `cut` already covers the legitimate cross-file write without making every item a potential target.
- **A root `files` array or a separate batch tool** — rejected: `text_ref.file` is per item, so a root list cannot describe which item targets which source; and a second tool would duplicate admission, prompts and verification.
- **Treat the whole call as N independent single-file transactions** — rejected: a failure after the first commit would need cross-store compensation; the shared transaction skeleton already owns that.

## Consequences

- One artifact covers all three profiles. A switch change is a live reload that remounts the agent's tool set; no rebuild, separate install or branch is needed.
- With both mutation switches off, no write tool is registered and no native-hide layer is installed, so the host's native editors and `write` remain visible. With at least one mutation tool registered, the native editor names are hidden per [ADR-0023](0023-native-editor-hiding-per-replacement-tool.md): `edit` hides the native `edit`/`str_replace_editor`, `apply_patch` hides only the native `apply_patch`, and the host's built-in `write` stays visible.
- The two mutation profiles share one engine and therefore one failure mode: a defect in the shared mutation path affects both. That is the accepted cost of a single implementation; the three-state matrix is what makes the shared behavior observable from both surfaces.
- `undo_last_edit` disappears from the model-visible tool list. Undo rows still ride every commit, but no prompt, config key or client control exposes an undo operation; a future model-facing undo would be a new decision, not a silent revival.
- The old item-level `file` payload now rejects with `E_BAD_PAYLOAD`; recorded transcripts that carry it remain renderable history, but the shape no longer validates for a new call. The removal is pinned by the admission test.
- The model-visible surface grows by one tool, so the release is a minor version: 0.3.12 → 0.4.0 under semantic-release.
- Verification is the repository gate `pnpm run verify`, which includes the three-state matrix and the old-shape rejection pin.
