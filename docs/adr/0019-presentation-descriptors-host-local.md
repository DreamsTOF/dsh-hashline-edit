# ADR-0019. Presentation Descriptors Are Host-Local; Web Client Cards Need a Client View

Date: 2026-11-04

## Status

Accepted (client-side rendering deferred as a separate work surface)

## Context

The three shadowed tools (`read`, `edit`, `undo_last_edit`) render in the Web GUI as plain text, while the built-in tools they shadow render as file cards and inline diffs. The assumed fix was to add the host-side presentation descriptors the built-ins declare: `presentCall`, `presentResult`, and `output.presentationMeta`. The upgrade delivered those descriptors: `read` carries a structured page (`path`/`offset`/`lines`/`totalLines`, 400 lines and 2,048 characters per card, line numbers taken from the served rows it actually leased), and `edit`/`undo_last_edit` carry a hunk projection of the rendered diff (24 hunks / 8 KiB, a whole block is dropped when over budget, never truncated). A 400-line `read` produces 13,040 bytes of meta — byte-for-byte equal to the built-in `read`'s own meta for the same window.

That is not enough for the Web GUI. The host's own package README states the boundary: “A tool can retain pure `presentCall()` and `presentResult()` methods for Host-local consumers. The built-in Web Client does not consume those values. It selects a renderer through `tool.call.toolview` and derives card props from raw call arguments, result content, failure state, and persisted metadata” (`packages/core/tools/README.md:89` in the DSH source tree; the installed copy carries the same sentence at `dsh-tools/README.md:95`). The client's own card models are also pinned to the built-in tools' argument names and envelopes: `validReadCall` requires `args.file_path`, `readCardModel` additionally requires the built-in `<path>…</path><type>file</type><content>…</content>` envelope, `intendedDiff` expects `file_path` plus `old_string`/`new_string`, and `TOOL_VARIANTS` has no `undo_last_edit` entry. The hashline wire contract (`file` + `edits[]`, `HASH│content` rows) intentionally differs from all of those.

## Decision

We will keep the host-side presentation descriptors and treat GUI card rendering as a separate client-side work surface.

1. **Host-local descriptors stay.** `read`/`edit`/`undo_last_edit` declare `presentCall`, `presentResult` and `presentationMeta` for host-local consumers (TUI, headless tooling, replay), with the caps above and no change to `content`/`details` semantics.
2. **The Web Client is not patched through descriptors.** Adding more host descriptors cannot change what the Web GUI renders, because the client never reads them.
3. **Client cards are deferred, not rejected.** The delivery path is a client plugin entry that registers `tool.call.toolview` for the hashline wire tools (or adapts their output into a client-recognized card model). This repository has no client entry today; that work is tracked as a separate surface rather than smuggled into the host layer.
4. **The boundary is documented where readers will look.** `dsh/README.md` “Presentation descriptors” states the host-local scope and the `tool.call.toolview` requirement; the handoff record names the client entry as the next step.

### Considered Options

- **Add more host-side descriptors until the GUI picks them up** — rejected: the Web Client does not consume the descriptor values at all, so no amount of host work changes the rendering.
- **Reshape the hashline wire to the client's built-in envelopes (`file_path`, `old_string`/`new_string`)** — rejected: it would break the anchored payload contract, its prompts and the byte-pinned tests, and would still leave `undo_last_edit` without a client variant.
- **Ship a client plugin inside this repository now** — rejected for this revision: the repository has no client entry or client build, and adding one is a different product surface with its own tests and packaging.
- **Accept the text rendering silently** — rejected: it loses the card/diff affordance the shadowed built-ins provide, and the reason is non-obvious without this record.

## Consequences

- Host-local consumers get truthful structured presentation data; the Web GUI continues to show the generic tool text until a client view exists.
- The upgrade does not regress the built-in tools' own cards: they are separate renderers, not shadowed.
- `dsh/tools/undo.test.ts` pins the meta caps (24 hunks / 8 KiB, truncation marker rules) and `dsh/tools/read.ts` pins the 400-line/2,048-character bounds, so a future attempt to “improve” the descriptors cannot silently exceed the budget.
- The next client-side task must register `tool.call.toolview` under the wire tool names and may reuse the existing `presentationMeta` as its data source; it must not change the host-side `content`/`details` contract.
