# ADR-0023 — Native Editor Hiding Is Scoped per Replacement Tool

Date: 2026-11-18

## Status

Accepted — supersedes the "hidden once any mutation tool registers" consequence of [ADR-0021](0021-one-bundle-three-switches-symmetric-briefs-single-file-edit.md); records the behaviour shipped since 0.4.1 (commit `9339b84`), including the edit-only native `apply_patch` denial.

## Context

The hide layer once used a fixed native list, so registering only `apply_patch` also hid the native `edit` and `str_replace_editor`, leaving the profile with no range-edit entry point while advertising no replacement for the tools it disabled.

## Decision

1. **Scope the hidden set to registered replacements.** Registering this plugin's `edit` hides the native `edit`/`str_replace_editor`; in an edit-only profile (no plugin `apply_patch`) the native `apply_patch` is hidden too, so turning off the plugin's `apply_patch` never re-exposes the host's. Registering `apply_patch` hides only the native `apply_patch`; with neither, no hide layer installs and every native tool stays visible.
2. **No guidance is cleared.** `tool:edit` guidance is registered by this plugin whenever its `edit` switch is on; the hide layer never clears a section, because a native `edit` is hidden only alongside this plugin's own `edit` brief.
3. **Documented, not re-implemented.** The runtime already scopes the set (`dsh/hide.ts`: `hiddenNames` gates the edit family on `toolNames.includes("edit")`). This record fixes the docs and comments that still described the old "either mutation tool hides all three" rule.

## Considered Options

- **Hide the whole native editor family whenever any mutation tool registers** — rejected: that is the defect this record corrects; it disables range editing with no replacement in an apply_patch-only profile.
- **Keep the old rule only in prose** — rejected: comments and `dsh/README.md` that contradict the shipped behaviour mislead the next change.

## Consequences

- apply_patch-only profiles keep the host's native `edit`/`str_replace_editor` visible; edit-only profiles hide the native `apply_patch` as well, so the profile has no `apply_patch` surface.
- The hide docs in `dsh/README.md`, `dsh/index.ts` and `cordis.patch.yml` describe the per-replacement behaviour.
