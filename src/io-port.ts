/**
 * The host IO port the core read path can consume instead of `node:fs`.
 *
 * This is deliberately read-only: mutation seams (`writeAtomic`, the edit
 * engine, undo) stay on `node:fs` per the M4 assessment, because a remote or
 * sandboxed backend needs target-keyed state and versioned writes that are
 * M6 work.
 *
 * Paths handed to `stat`/`readRange`/`readFile`/`access` are already resolved
 * by {@link CoreReadIo.resolve}; the resolved value is opaque to the caller
 * (a local real path or a backend target key), and only the port interprets
 * it. `readRange` exists so the detection branch never has to buffer a whole
 * large file: the caller reads the sniff window and subsequent chunks.
 * @module pi-better-edit/io-port
 */

/**
 * A stable file identity a backend can supply. Absent when the backend has no
 * durable `ino`/`ctime` (a remote or sandboxed target). ADR-0043 stat adoption
 * is skipped for an identity-less target; the read path falls back to content
 * hashing and never fabricates an identity.
 */
interface CoreFileIdentity {
  /** Platform/backend inode-like identity. */
  readonly ino: number;
  /** Last status-change time in epoch milliseconds. */
  readonly ctimeMs: number;
  /** Last modification time in epoch milliseconds. */
  readonly mtimeMs: number;
}

/** The stat facts the read path uses (a subset of `fs.Stats`). */
export interface CoreFileStat {
  /** Size in bytes when the backend can report it. */
  readonly size?: number;
  /** Stable identity, or absent when the backend cannot supply one. */
  readonly identity?: CoreFileIdentity;
  /** Whether this path is a regular file. */
  isFile(): boolean;
  /** Whether this path is a directory. */
  isDirectory(): boolean;
}

/** Read-only IO seam the core read path can consume instead of `node:fs`. */
export interface CoreReadIo {
  /** Canonicalize an absolute request path in this backend's world. */
  resolve(path: string): Promise<string>;
  /** Stat a resolved path; a missing path rejects with an `ENOENT`-coded error. */
  stat(path: string): Promise<CoreFileStat>;
  /** Read `[offset, offset + length)` of a resolved file without buffering the whole file. */
  readRange(
    path: string,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  /**
   * Read a whole resolved file; the governed decode needs complete bytes, and
   * the UTF-8 round-trip oracle calls it only on suspicion. Bounded by the
   * caller's `MAX_BYTES`.
   */
  readFile(path: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Check access with a POSIX `R_OK`/`W_OK`/`X_OK` bitmask. */
  access(path: string, mode: number): Promise<void>;
}

/**
 * Project a {@link CoreFileStat} onto the core's four-field `FileStats`.
 * Returns `undefined` when the backend supplies no stable identity or no size,
 * so callers cannot accidentally fabricate a stat key.
 */
export function fileStatsOf(stat: CoreFileStat):
  | {
      ino: number;
      size: number;
      mtimeMs: number;
      ctimeMs: number;
    }
  | undefined {
  if (stat.identity === undefined || stat.size === undefined) return undefined;
  return {
    ino: stat.identity.ino,
    size: stat.size,
    mtimeMs: stat.identity.mtimeMs,
    ctimeMs: stat.identity.ctimeMs,
  };
}
