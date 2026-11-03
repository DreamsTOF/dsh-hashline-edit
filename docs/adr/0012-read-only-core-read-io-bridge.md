# ADR-0012. Read-Only CoreReadIo Bridge: GO for Reads, NO-GO for Mutation

Date: 2026-11-03

## Status

Accepted

## Context

The upstream core grew on `node:fs` and `node:sqlite`: file loading and detection call `node:fs/promises`, writes use the local atomic temp+rename path, and snapshot/lease state lives in a local SQLite store keyed by path and `stat(2)` identity. A dsh `ctx.fs` backend is target/version-based and may execute in a different process or sandbox; there is no host path to hand it, no local inode in general, and no way to run the local SQLite store against the remote bytes.

The read path is the part with a small, separable surface. It needs bytes, metadata, and access checks; it does not need mutation, directory listing, or the store's write transactions. The M4 assessment measured a read-only injection as small compared with a full port, and the M5 implementation provided the final measurements below. The mutation path is different: a remote write must be guarded by a backend version, and the served/snapshot state must be keyed by an opaque target rather than an absolute path or a local inode.

## Decision

We will adopt a read-only `CoreReadIo` bridge in M5, and will not bridge the mutation path before M6.

1. **The read port.** `CoreReadIo` accepts `resolve`, `stat`, `readRange`, `readFile`, and `access`. `readRange` is explicit so detection can stream the sniff window and later chunks; `readFile` remains for the strict-UTF-8 whole-file admission and the UTF-8 round-trip oracle. `stat` exposes an optional size and an optional stable identity.
2. **Read-path threading.** The optional port is accepted by `loadFileKindAndText`, `decodeNormText`, `fileSnap`, `prepareFile`, `valAccess`, and `readBytes`. The local `node:fs` path remains the default when no port is supplied.
3. **Adapters and selection.** `dsh/fs.ts` has a local `FileIO` adapter and a `ctx.fs` adapter (`resolve`/`stat`/`readByteRange`/`readBytes`/`processPath`, with a bounded target cache). `dsh/index.ts` builds one port per agent, selects `ctx.fs` when the service is mounted, falls back to local `node:fs`, and passes the port to the read tool and its read-expansion provider.
4. **Identity fallback.** A `ctx.fs` stat exposes an opaque `version`, not `ino`/`ctime`. The adapter therefore reports no stable identity; `fileStatsOf` returns `undefined`, `prepareFile` has no `statKey`, ADR-0043 stat adoption is skipped, and the read path falls back to content hashing. It never invents an inode or a stat key. Local `node:fs` keeps the four existing identity fields and today's adoption behavior.
5. **Measured read cost.** The M4 spike was 9 code files and +229/−8 lines (99 lines in two new files) with the bridge tests green. Productionizing in M5 (including the `ctx.fs` adapter, UTF-8 admission integration, edit/undo local guard, and documentation) touched 14 files with +789/−60 lines. The M5 gate was `pnpm run typecheck` green, 6/6 bridge tests green, and `pnpm test:win` green with 264 passed / 4 skipped test files and 2905 passed / 30 skipped tests.
6. **Mutation NO-GO until M6.** `writeAtomic`, the mutation engine, and undo remain on `node:fs`. `hash-store` and `snapshot-store` are `node:sqlite` identity stores keyed by absolute path and local stat fields; a remote backend needs target-keyed state and versioned remote writes. The host's `ctx.fs` already exposes versioned `writeText`/`editText` in `0.2.1-rc.2`, so the missing piece is the store's target-keyed identity, not the write primitive. `edit` and `undo_last_edit` therefore fail closed with a typed `E_NOT_FOUND` when the target is not reachable through the local `FileIO`.

### Considered Options

- **Full `ctx.fs` bridge in M5** — rejected. It would require re-keying the SQLite snapshot/lease store by an opaque target, replacing the stat-identity contract, and adding a version-guarded write/edit/undo path before the read bridge could be trusted. That is M6 work, not a read-path extension.
- **No bridge; keep local reads only** — rejected. It makes remote/sandboxed reads impossible and leaves the read path on a host path the backend does not share.
- **Bridge reads with a fabricated identity** — rejected. Inventing `ino`/`ctime` from `FsInfo.version` would create a stat key the backend never observed and could falsely adopt an unrelated snapshot. Identity-less targets must fall back to content hashing.
- **Whole-file read only** — rejected for detection: it buffers large files before classification. `readRange` keeps the detection branch streaming; the remaining whole-file reads (governed decode and normalized text) are documented follow-up work.
- **Bridge mutations alongside reads** — rejected until the store and versioned-write contract exists; a half-bridged edit could silently lose the remote version guard.

## Consequences

- Read, read expansion, and shell-view serving work through a mounted `ctx.fs` as well as the local fallback; edit and undo stay local-only and fail closed for remote-only targets.
- Local behavior is intended to remain byte-identical: the local adapter supplies the same `ino`/`ctime`/size fields and ADR-0043 adoption continues.
- The remaining read-side limitations are explicit: strict-UTF-8 admission still reads a bounded whole file, normalized text is materialized as a whole, and the grammar cache is host-local while `readTextFile` is bridge-backed.
- M6 must provide target-keyed `hash-store`/`snapshot-store` state before the read bridge can be called a full `ctx.fs` bridge. The host-side versioned write primitives (`ctx.fs.writeText`/`editText`) already exist in `0.2.1-rc.2`, so the remaining work is store identity and the mutation port.
- Implementation and tests: [`src/io-port.ts`](../../src/io-port.ts), [`dsh/fs.ts`](../../dsh/fs.ts), [`dsh/io-bridge.test.ts`](../../dsh/io-bridge.test.ts); status details in [`dsh/README.md`](../../dsh/README.md).
