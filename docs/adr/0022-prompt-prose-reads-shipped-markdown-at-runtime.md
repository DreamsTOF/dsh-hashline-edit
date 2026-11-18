# ADR-0022 — Prompt Prose Reads the Shipped Markdown at Runtime

Date: 2026-11-18

## Status

Accepted — reverses the 0.3.12 build-time inlining of `prompts/*.md` into `src/prompts-bundled.ts` (which carried no ADR); the static-guidance-injection rule of [ADR-0021](0021-one-bundle-three-switches-symmetric-briefs-single-file-edit.md) is unchanged, as is the width-neutrality rule of [ADR-0020](0020-configurable-anchor-width-3-4.md).

## Context

Until 0.3.12 the prompt loaders (`src/prompts.ts` `loadP`/`loadGuide`) read `prompts/*.md` from disk through `new URL(relativePath, import.meta.url)`. 0.3.12 compiled those files into a generated `src/prompts-bundled.ts` table and dropped `prompts` from the package `files`, on the argument that a second on-disk copy could go stale.

That inline table made the prompt text a build product: a prose edit required regenerating the bundle and rebuilding before it could reach a model, and the shipped markdown that `README.md` and `dsh/README.md` still described no longer matched what the code served — the docs kept claiming `prompts/` was shipped while `files` omitted it.

## Decision

1. **File-is-source again.** `src/prompts.ts` reads `prompts/*.md` from disk at load time; `{{HASH_LEN}}` is still resolved from the build's `HASH_LEN`. `src/prompts-bundled.ts` and `scripts/gen-prompts.mjs` are removed, and the `prompts:gen`/`prompts:check` scripts are gone.
2. **The markdown ships.** `prompts` is in `package.json` `files`, so an installed copy carries the bodies the loaders read. Editing a prompt file and loading the rebuilt plugin changes the served text; there is no separate override file.
3. **All three tool descriptions resolve their own markdown.** `read`, `apply_patch` and `edit` load `prompts/read-description.md`, `prompts/apply-patch.md` and `prompts/edit.md` respectively. The read description moves out of its source constant into its markdown file.
4. **Static guidance injection, now bullets-only.** Each guidance section registers once per agent and resolves its `<tool>-guidelines.md` bullets at registration ([ADR-0021](0021-one-bundle-three-switches-symmetric-briefs-single-file-edit.md)). The `<tool>.md` prose is the tool description only, so the intro paragraph that duplicated it is dropped; `guidanceText` renders an empty intro as the bullets alone. `prompts/read.md` and `prompts/write.md` were pure intros, so their non-duplicate sentences fold into `read-description.md` and `write-guidelines.md` and the two files are removed.

## Considered Options

- **Keep the inline table and only switch the runtime path** — rejected: the table is a second copy that must be regenerated, which is the drift the change exists to remove.
- **Read from disk with a fallback to the inline table** — rejected: a fallback keeps the stale copy alive and lets a package missing `prompts/` serve silently instead of failing at load.
- **Keep the read description as a source constant** — rejected: the three tool descriptions should share one file-is-source mechanism.

## Consequences

- A prose edit is `edit prompts/*.md` plus loading the rebuilt plugin; no generator step.
- A package that omits `prompts/` fails at load instead of serving stale text, so the `files` list and the loaders must stay in step (pinned by the release-contract and entry tests).
- The build no longer runs a prompt-compilation step.
