# dsh adapter

This directory is the DeepSeek Harness (dsh) host layer for the hashline core.
It is **ours**: upstream merges never touch it, and nothing here may be merged
back into `src/`.

## Boundary

| Area | Owner | Rule |
| --- | --- | --- |
| `src/**` | upstream `pi-better-edit` | Semantic source. Port behavior by merging upstream; do not fork logic here. |
| `index.ts` | upstream | pi extension entry. Excluded from the dsh build. |
| `dsh/**` | this repo | dsh wiring only: tool registration, fs bridge, sandbox, encoding governance, guidance, metrics. |

The rule of thumb: if a change would be meaningful to a pi user, it belongs in
`src/` and should go upstream. If it only exists because dsh has different
services, it belongs here.

## Layout (grows per milestone)

- `metrics/` — JSONL tool-call telemetry and the offline summarizer (M0).
- `tools/` — `read` / `edit` / `undo_last_edit` registration and payload mapping (M1).
- `fs/` — `ctx.fs` bridge, sandbox policy, encoding governance (M1).
- `guidance/` — per-preset prompt sections (M1).
- `shell/` — pwsh output-to-anchor alignment (M4).

## Build exclusion

`tsconfig.json` excludes the pi extension entry and the pi-coupled host files.
The upstream test suite still runs against `src/**` unchanged, so the semantic
baseline stays measurable.
