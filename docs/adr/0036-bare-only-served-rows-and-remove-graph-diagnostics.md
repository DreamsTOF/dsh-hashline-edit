# ADR-0036: Bare-Only Served Rows (Full Base62) and the Removal of the Codegraph and Diagnostics Surfaces

Date: 2026-12-13

## Status

Accepted — supersedes [ADR-0034](0034-line-number-gutter-and-two-token-codebook.md) (the line-number gutter and the width-3 two-token codebook), [ADR-0035](0035-bare-row-gutter-and-string-replace.md) (the `rowGutter` switch and the arrow/native modes), [ADR-0028](0028-codegraph-tools-spawn-cli-and-serve-anchors.md) (the `codegraph_*` surface) and [ADR-0032](0032-anchored-diagnostics-tool.md) (the `diagnostics` surface); amends [ADR-0002](0002-tokenizer-stable-4-character-anchors-canon-v3.md) (the width-4 all-digit reservation) and [ADR-0020](0020-configurable-anchor-width-3-4.md) (the width-3 usable space and generations).

## Context

Three unrelated problems were each being carried as configuration, and each configuration axis cost more than the thing it configured.

**Row shape.** [ADR-0034](0034-line-number-gutter-and-two-token-codebook.md) prefixed every served row with a display-only line-number gutter (`12→`, or `12: ` in the opt-in native gutter) and, to keep an anchor legible next to a line number, reserved anchor spellings: at width 3 the 157,943 three-character spellings that tokenize to exactly two tokens on DeepSeek-V4.1, at width 4 the 10,000 all-digit spellings inherited from [ADR-0002](0002-tokenizer-stable-4-character-anchors-canon-v3.md). [ADR-0035](0035-bare-row-gutter-and-string-replace.md) then added `bare` as a third `rowGutter` mode — no line number, therefore no reservation, therefore the full `62^N` space — which left the codebase carrying three row renderings, two anchor-space rules and three anchor generations, all of it existing to justify one prefix the model never addressed. The gutter costs tokens on every served row, and `bare` showed that the model navigates by anchors alone: nothing in the read/edit/apply_patch contract ever consumed a line number.

**Optional surfaces.** [ADR-0028](0028-codegraph-tools-spawn-cli-and-serve-anchors.md) added eight `codegraph_*` tools that spawn an external `codegraph` CLI, and [ADR-0032](0032-anchored-diagnostics-tool.md) added a `diagnostics` tool that spawns `cargo` or `tsc`. Each brought a switch, a `Config` key, a prompt section, a prompt file, a subprocess locator, an expected-failure message catalogue and its own test matrix. Neither surface was ever a precondition for the anchored editing contract: they answered questions about *where* code is, while this plugin's contract is about *what a served row is*. Both also made an external tool part of a documented requirement set, which is a support cost with no anchor-shaped payoff.

**Live configuration.** Every switch is a volatile `dsh` config field, so saving one from the Plugins page writes the running reference and emits one instance-local `loader/volatile-update`. On DSH 0.3 a volatile-only change does **not** re-run `apply`. The plugin had been registering tools on the root scope as well as each agent's scope (the root registration mirrored the schema and existed to keep the root's tool view consistent). A root-layer tool definition registered before the save therefore outlived the save, and the agents inherited it through scope inheritance: the reported symptom was a card switch that saved successfully, showed the new value, and left the tool visible and callable.

## Decision

We will serve bare rows only, draw anchors from the full base62 space at every width, delete the `codegraph` and `diagnostics` surfaces outright, and register every tool on its own agent's scope with a volatile reconcile.

1. **Served rows are bare, unconditionally.** A served row is `HASH│content`: the build-width base62 anchor, then `│` (U+2502), then the line's own content, with nothing before the anchor. A folded page renders `HASH│opening line` for a single-line item and `HASH1..HASH2│opening line` for a multi-line one; its gap row is `HASH1..HASH2│… (N lines) …`. A `verbatim` page is the file's plain text, with no prefix and no anchors. `formatServedRow(hash, content)` is the single row builder; `lineGutter`, `rangeGutter`, `RowGutter`, `applyConfigRowGutter`, `configureAnchorSpace`, `src/hashline/row-mode.ts` and `src/hashline/anchor-codebook.ts` no longer exist.
2. **Anchors always use the full base62 space.** `USABLE_HASH_SPACE = HASH_SPACE = 62^N`, `MAX_HASH_LINES = USABLE_HASH_SPACE`. At width 3 that is 238,328; at width 4, 14,776,336. No spelling subset is reserved and no all-digit sub-cube is excluded, because no row carries a line number for an anchor to be confused with.
3. **The parser keeps one-sided tolerance.** `ROW_GUTTER_PREFIX` and `stripLineGutter` (`src/hashline/gutter.ts`) still recognise one leading `12→`, `12: `, `12..30→` or `12..30: ` prefix, so a row recorded by an earlier release — in a transcript, a store or a pasted call — resolves to its anchor instead of failing on a line number. Tolerance only: nothing may ever build such a row again.
4. **The anchor generation does not move.** `anchorGenerationFor` returns `6` at width 4, `5` at width 3 and `200 + width` otherwise. These are exactly the generations the bare anchor space already ran under while `bare` was one of three modes, so retiring the gutter invalidates no stored anchor: every anchor a bare session ever served keeps resolving, and no session pays a spurious hard re-read.
5. **The `codegraph` and `diagnostics` surfaces are deleted entire** — both directories under `dsh/`, both prompt files (`prompts/codegraph-guidelines.md`, `prompts/diagnostics-guidelines.md`), both `tool:codegraph` / `tool:diagnostics` guidance sections, and the `codegraph`, `codegraphPath` and `diagnostics` config keys. The external `codegraph` CLI and the `cargo`/`tsc` toolchains are no longer requirements of anything.
6. **Root scope registers no tools.** Every tool registers inside its own agent's scope (`agent.ctx.effect`), and nothing is registered at root. The root mirrors the guidance sections only, because the prompt UI reads global sections. One `loader/volatile-update` listener reconciles every live agent against the resolved switches: dispose the agent's previous install, then install again. A tool definition can therefore never outlive the switch that authorised it, and no agent can inherit a stale root-layer registration.
7. **The configuration surface is five switches and one string key.** The six volatile keys are `read` (`true`), `applyPatch` (`true`), `edit` (`false`), `rg` (`true`), `writeAutoRead` (`false`) and the string `rgPath` (`""`). The Plugins-page card exposes the five booleans as switches; `rgPath` is a key, not a switch. The guidance surface is five sections — `tool:read` (default order 1100), `tool:rg` (1500, occupying the native `TOOL_GREP` slot), `tool:write` (1300), `tool:apply_patch` (1350), `tool:edit` (1360) — each registering only for the tool it describes.

### Considered Options

- **Keep the three-mode `rowGutter` switch and only default to `bare`** — rejected: the mode existed to select a prefix and two anchor reservations, so keeping it keeps three generations, two anchor-space rules and a renderer branch on every surface in exchange for a prefix nothing consumed. `bare` is not a preference; it is the only shape the contract needs.
- **Keep the width-3 two-token codebook for tokenizer stability** — rejected: the codebook existed to keep an anchor a clean two-token unit *next to a line number*. Once the row has no line number, reserving 80,385 of the 238,328 spellings buys a property no consumer needs and shrinks the address space below the previous admission budget.
- **Retire the codebook but keep the all-digit reservation at width 4** — rejected: a pure-digit anchor is only confusable with a line number when the row shows one. With bare rows the confusion has no source; keeping the reservation would be a rule whose justification was deleted.
- **Keep `codegraph` and `diagnostics` behind their switches, defaulted off** — rejected: an off-by-default surface still costs its schema key, prompt file, guidance section, locator, message catalogue and test matrix, and it keeps an external tool in the documented requirement set. The two surfaces are separate products; the anchored-row contract is this one.
- **Keep the root-scope tool mirror and only fix its disposal order** — rejected: the failure is not a disposal bug. `apply` does not re-run on a volatile-only change, so any root-layer registration has no code path that could repair it on save; removing the registration removes the mechanism instead of racing it.
- **Bump `ANCHOR_GENERATION` so the retired gutter is visible in the store** — rejected: the row shape is presentation state, not anchor identity. A bump would force every session to re-derive every anchor for no change in the space, and would strand the anchors of the bare sessions this change is meant to preserve.

## Consequences

### Why the row gutter is gone

One row shape now flows through every surface — the served page, the folded page, the shell view, the grep/`rg` view and the reject-and-serve fresh-read block — from one builder, with no per-surface gutter argument. Prompt prose loses the `{{GUTTER}}` placeholder and the arrow/native distinction, and shipped examples show bare rows. The cost is the one real thing the gutter bought: a human reading a page no longer sees line numbers, and page headers (`[Lines A-B of N total]`, `[Bash view: …]`) are now the only place a position appears. Old rows stay readable in both directions because the tolerance in decision 3 is one-sided.

### Why codegraph and diagnostics are gone

Both were read-only surfaces that spawned an external process and turned its printed text into served rows. Their value was real but conditional — an indexed repository, or a project with a working `cargo`/`tsc` — and that conditionality leaked into the plugin's own contract as two switches, two config keys, two prompt files and two guidance sections that could not be exercised without third-party state. Deleting them makes the requirement set honest: the plugin needs Node, ripgrep and a file tree. Nothing about anchors, leases, verification or the mutation transaction depended on either surface, and no tool, prompt or config key survives them; a profile override that still names `codegraph`, `codegraphPath` or `diagnostics` is refused by the schema rather than silently ignored.

### Why the root registration layer is zeroed

The root-scope registration was an assumption that `apply` would re-run and could repair it. On DSH 0.3 that assumption is false for volatile-only changes, and a registration that cannot be repaired on the event that changes it is a defect waiting for a user to find it. Registering only on agent scopes makes the invariant structural: the set of registered tools is a pure function of (agent, resolved switches), and the reconciler re-derives it from the new switches. The root keeps the guidance mirror because the prompt UI reads global sections, and that mirror is rebuilt in the same event.

### Why a saved panel switch did not hide a tool, and what fixed it

Root cause: the plugin registered each tool on the agent's scope **and** mirrored it at root. A volatile save emitted `loader/volatile-update` without re-running `apply`, so the root-layer definition registered by the previous load stayed in place and the agent inherited it — the agent's own (correctly disposed) registration was not the only source of the tool, so the tool remained visible and callable while the card showed the switch off. Fix: (a) no tool is registered at root at all, and (b) each `loader/volatile-update` reconciles every live agent — dispose the previous install, re-install from the resolved switches — so a flip, including a flip back, always lands. The same event rebuilds the root guidance mirror.

### Migration

- **Old records still parse.** A transcript, store or pasted call holding `12→HASH│content` resolves to its anchor through `stripLineGutter`; `ROW_GUTTER_PREFIX` is the only surviving part of the gutter.
- **Stored anchors stay valid.** Bare generation 6 (width 4) and 5 (width 3) are unchanged, so nothing is re-derived and no lease is lost.
- **Configuration keys removed:** `codegraph`, `codegraphPath`, `diagnostics`, and the never-shipped row-gutter axis (`rowGutter`, `PI_BETTER_EDIT_ROW_GUTTER`). A row or profile that still names one is refused by the schema.
- **Anchor space grows at width 3:** 157,943 → 238,328 usable spellings, which also lifts the anchor-space ceiling back above `SERVED_MAX_LINES`.
- **Prompt surface shrinks** from seven sections and seven prompt files to five of each.
- **Test pins that asserted a rendered gutter** are gone; the ones that assert the tolerance in decision 3 remain, so a future change cannot quietly start rendering a prefix again.
