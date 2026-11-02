# Upstream cursor

- Repository: <https://github.com/Rianico/pi-better-edit>
- Cursor: `673964c568a304ef2dcc71b4bf7b631c46616ffb`
- Tag: `v2.16.0`
- Recorded: 2026-11-02

## Policy

`pi-better-edit` is the semantic source for the hashline core. The `dsh` branch
keeps upstream history and the upstream tree; the dsh adapter lives in `dsh/`
and is never merged from upstream.

## Sync procedure

1. `git fetch upstream`
2. `git log --oneline <cursor>..upstream/main` — classify each commit: semantic
   (core behavior) vs scaffold/CI (ignored).
3. `git merge upstream/main` on `dsh`. Conflicts are expected only in files the
   dsh adapter intentionally replaces; resolve them in `dsh/`, never by editing
   `src/` semantics.
4. Run `pnpm run typecheck && pnpm test`.
5. Update this file's cursor and tag, and append the range to the table below.

## History

| Date | From | To | Note |
| --- | --- | --- | --- |
| 2026-11-02 | — | `673964c` (v2.16.0) | Initial dsh branch base. |

## Windows adaptation patches

This branch targets Windows only. The files below carry deliberate Windows fixes and are
expected merge-conflict points; a sync resolves them by keeping the Windows behavior.

| File | Change | Why |
| --- | --- | --- |
| `scripts/build-dist.mjs` | run esbuild's JS entry through `process.execPath`; shell only for bundler provisioning | `node_modules/.bin` entries are `.cmd` shims that CreateProcess cannot execute, and Node 26 rejects `execFileSync` + `shell` with EINVAL |
| `src/hash-store.ts` | close the SQLite handle when an open hook throws | POSIX unlinks open files; Windows keeps the leaked handle locked and the next open blocks until process exit |
| `test/core/{anchor-file-scope,anchor-walk-identity,config-relocation,fs-write,hash-store-open-stamp,path-utils,store-janitor-hooks}.test.ts` | platform-aware expectations and timeouts | POSIX separators, 8.3 short-name realpath, path-seeded pin values, NTFS lock latency |
| `test/tools/edit.foreign-cut-undo.test.ts` | skip the `chmod 0o500` crash window on win32 | NTFS does not enforce POSIX mode bits |

Gate: `pnpm test:win` (config: `vitest.config.windows.ts`). Excluded suites are listed
there with the reason they cannot run on Windows; the list must shrink, never grow.
