# ADR-0039: Native Output Format Is a Pure Host Pass-Through

Date: 2026-12-31

## Status

Accepted — amends [ADR-0037](0037-output-format-native.md) (retires its native read rendering, prompt switching, unanchored `rg` rendering, shell pass-through and native write auto-read) and relates to [ADR-0036](0036-bare-only-served-rows-and-remove-graph-diagnostics.md) (the `HASH│content` row contract and the configuration surface).

## Context

[ADR-0037](0037-output-format-native.md) added `outputFormat: "native"` to remove anchors from the anchor-producing surfaces while keeping this plugin's own `read` / `edit` / `apply_patch` / `rg` tools registered and re-prompting them with `*-native.md` variants. That left `native` as a second, plugin-owned rendering of the host page: the plugin still shadowed `read`, hid the native editors and `grep`, injected five `tool:*` guidance sections, installed the write and shell hooks, and shipped a mirror of the host's renderer (`dsh/tools/read-native.ts`) plus eight `prompts/*-native.md` files, all so a no-anchor session could keep using this plugin's tools.

A no-anchor session does not need any of that. When no anchor is served, `read`, `write`, `edit`, `apply_patch` and `grep` are exactly the host's own tools: their schemas, pages, renderers, briefs and recovery messages are the host's contract, and a session that wants them is better served by the host's definitions than by a mirrored subset with plain-text prompt overrides. The frontier-model pass-rate gap between the plugin's anchor toolset and plain host editing has also narrowed; the remaining value of anchors is token economy and fail-closed state safety, both of which only the `anchored` mount exercises.

## Decision

We will make `outputFormat: "native"` hand the anchor file surfaces back to the host; only the format-independent `rg` search tool stays mounted.

1. **No anchored editor tool is registered.** In `native` the plugin registers none of `read`, `apply_patch` or `edit`; the `read`, `applyPatch`, `edit` and `writeAutoRead` switches are ignored (`anchoredSurfaces` gates them in `dsh/index.ts`). The host's own `read`, `write`, `edit` and `apply_patch` remain visible and serve the model unchanged. `rg` is not an anchor surface and stays registered in both formats when its `rg` switch is on.
2. **No native editor is hidden.** The hide layer installs the three native editor denies only in `anchored`; in `native` the host's `apply_patch`, `edit` and `str_replace_editor` stay visible with their own briefs. Because `rg` replaces the host `grep`, the native `grep` and its `tool:grep` brief are hidden whenever `rg` is on, in both formats. The `anchored` hide state is otherwise unchanged.
3. **No guidance is injected for the host editors.** `registerGuidanceSections` registers no `tool:read` / `tool:write` / `tool:apply_patch` / `tool:edit` section in `native`; the host's own briefs are untouched. `tool:rg` registers in both formats and selects `prompts/rg-guidelines-native.md` in `native`; the other seven `*-native.md` variants are deleted.
4. **No hook is installed.** `registerWriteHook` and `registerShellHook` are installed only in `anchored`; in `native` `writeAutoRead` does nothing and the shell/grep views are never rewritten, so no `fs/observed` publication comes from the plugin and no `shell_view` metric exists.
5. **The native rendering code and prompt variants are removed.** `dsh/tools/read-native.ts`, the seven `prompts/*-native.md` files for read / write / apply_patch / edit and the `outputFormat` branches on the `read` / `edit` / `apply_patch` builders, the write hook and the shell hook are deleted; only `rg` keeps its own native text and `prompts/rg-guidelines-native.md`, so there is no second read renderer to keep aligned with the host.
6. **`rg` and the vendored `tools` bundle are independent.** `rg` (gated only by its `rg` switch) registers in both formats and replaces the native `grep`; `glob` / `glob_result` / `msys_bash`, `msysAdapter` and `bashProxy` keep their own switches in both formats.
7. **The settings card reflects the mount.** The `read`/`applyPatch`/`edit`/`writeAutoRead` switches are disabled while `native` is selected (`rg` stays live); the format labels read `Anchored (HASH│content)` / `Native (host tools + rg)` and `带锚点（HASH│content）` / `纯原生（宿主工具 + rg）`.

### Considered Options

- **Keep native as a second plugin-owned renderer (ADR-0037)** — rejected: it duplicates the host's read renderer, page caps, footers and every tool brief, must be re-pinned against host changes, and delivers a session that asked for host-native behavior a plugin-shaped approximation of it.
- **Drop `rg` in `native` as well** — rejected: the host `grep` is a fixed-argv vendored ripgrep call, weaker than the user's own `rg`, and `rg` is not an anchor surface — it serves line-numbered text without anchors. Keeping it means the native `grep` must stay hidden while `rg` is on.
- **Keep `native` as "same tools, same prompts, only rows change"** — rejected: that was ADR-0037's model and it still owned the `read` schema, shadowed the host read and injected guidance; "no anchors" cannot be a presentation-only change if the plugin keeps owning the tool.
- **Delete `outputFormat` and ship only anchored** — rejected: a user may want the bundle's `glob` / `msys_bash` or a live switch that turns the anchor stack off without uninstalling, and the volatile key already reconciles live agents.

## Consequences

### What becomes easier

- For the file editors, `native` is exactly the host toolset: no schema, prompt, page format or recovery message to keep aligned with the host, and no hidden native editor to explain. `rg` stays available, so system ripgrep search does not depend on the output format.
- A volatile flip between `anchored` and `native` still re-mounts every live agent; in `native` the anchor install is empty, and a flip back to `anchored` re-registers the whole stack.
- The plugin's surface shrinks: seven `*-native.md` prompt files (only `rg-guidelines-native.md` stays), the native read renderer, its oracle and acceptance tests, and the `outputFormat` threading through the read/edit/apply_patch builders and both hooks are gone.

### Costs and risks

- A `native` session loses this plugin's transactional `apply_patch`, `edit`'s `text_ref` / `indent` / `expand`, post-edit diff rows and write auto-read; it gets the host's own `edit` / `apply_patch` semantics (the host `apply_patch` is preflight-only and does not roll back a failed commit).
- The native `grep` is hidden whenever `rg` is on, in both formats; a profile that wants the host `grep` must turn the `rg` switch off.
- `read`'s UTF-8-only admission and BOM/CRLF normalization no longer apply in `native`; the host read serves the file's bytes directly.
- A profile that wants the hashline toolset with plain-text editing (ADR-0037's mixed mode) no longer has a switch; it must stay `anchored` (whose `edit` / `apply_patch` still accept `old_string`/`new_string` and fragment hunks).

## References

- [ADR-0037](0037-output-format-native.md) — the native rendering this replaces (amended).
- [ADR-0036](0036-bare-only-served-rows-and-remove-graph-diagnostics.md) — bare `HASH│content` rows and the configuration surface.
- Implementation: `dsh/index.ts` (`anchoredSurfaces`, `guidanceToggles`), `dsh/guidance.ts`, `dsh/rg/tools.ts`, `dsh/output-format.ts`, `dsh/client/index.tsx`, `prompts/rg-guidelines-native.md`, `test/integration/output-format-native.test.ts`.
