/**
 * The dsh `read` tool's ADR-0043 stat-identity adoption tests.
 *
 * Mirrors the core's `test/integration/stat-identity-adoption.test.ts`: an
 * unchanged (ino, size, mtime, ctime) identity adopts the committed snapshot and
 * reuses its anchors; a touched file re-materializes and re-stamps the observed
 * identity; a forged same-size/same-mtime identity still falls back to the
 * content hash because the committed canon no longer agrees with the bytes.
 *
 * The adoption seam is observed through `prepareFile` (`statAdoption`), the
 * `file_snapshots` row (`stat_key`), `findStatSnapshotFor`, and spies on the
 * materialization entry points. `test/support/isolate-store.ts` (vitest
 * `setupFiles`) keeps the store under the worker's own temp root.
 */

import {
  mkdtemp,
  readFile as fsReadFile,
  readdir as fsReaddir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";

import type { FileIO, ToolDependencies } from "../contracts.js";
import { buildReadTool } from "./read.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { prepareFile, statKeyOf } from "../../src/file-content/index.js";
import {
  adoptStatSnapshotFor,
  findStatSnapshotFor,
  snapshotHashFor,
  upsertSnapshotsFor,
} from "../../src/snapshot-store/index.js";
import { resolveTarget } from "../../src/fs-write.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";
// WHY: the adoption counter lives on the store seam itself; wrapping the real
// WHY: exports keeps every other path executing the production implementation.
vi.mock("../../src/snapshot-store/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/snapshot-store/index.js")>();
  return {
    ...actual,
    adoptStatSnapshotFor: vi.fn(actual.adoptStatSnapshotFor),
    upsertSnapshotsFor: vi.fn(actual.upsertSnapshotsFor),
  };
});
const CONTENT_A = "alpha\nbravo\ncharlie\ndelta\n";
// WHY: same byte length, same line count, every line's canon different — the
// WHY: change an identity that failed to advance would otherwise hide (ADR-0043).
const CONTENT_B = "alphA\nbravO\ncharliE\ndeltA\n";

const HASH_ROW = new RegExp(
  `^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?([A-Za-z0-9]{${HASH_LEN}})│(.*)$`,
);

interface SnapshotRow {
  snapshot_id: number;
  snapshot_hash: string;
  line_count: number;
  stat_key: string | null;
}

const roots: string[] = [];
const io: FileIO = {
  async read(path, signal) {
    signal?.throwIfAborted();
    return new Uint8Array(await fsReadFile(path));
  },
  async write(path, data, signal) {
    signal?.throwIfAborted();
    await writeFile(path, data);
  },
  async stat(path, signal) {
    signal?.throwIfAborted();
    try {
      const info = await stat(path);
      return {
        path,
        size: info.size,
        mtimeMs: info.mtimeMs,
        mode: info.mode,
        isFile: info.isFile(),
        isDirectory: info.isDirectory(),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  },
  async readdir(path, signal) {
    signal?.throwIfAborted();
    return (await fsReaddir(path)).sort();
  },
};
const deps: ToolDependencies = {
  io,
  sandbox: {} as unknown as ToolDependencies["sandbox"],
};
const tool = buildReadTool(deps);

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

/** A fresh per-test directory on top of the worker-isolated store. */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-read-stat-"));
  roots.push(dir);
  return dir;
}

let sessionCounter = 0;

/** A dsh run context carrying just the facts `resolveToolContext` resolves. */
function makeExec(cwd: string): { exec: ToolRunContext; sessionKey: string } {
  sessionCounter += 1;
  const sessionKey = `read-stat-session-${sessionCounter}`;
  const session = { header: { cwd } };
  const agent = {
    id: sessionKey,
    session,
    ctx: {
      get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined),
    },
  };
  const exec = {
    callId: "call-read",
    name: "read",
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext;
  return { exec, sessionKey };
}

/** The anchors of the served rows, in file order. */
function anchorHashes(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    const match = HASH_ROW.exec(line);
    return match?.[1] === undefined ? [] : [match[1]];
  });
}

async function snapshotRows(canonicalPath: string): Promise<SnapshotRow[]> {
  const store = await loadHashStore();
  return store.db
    .prepare(
      "SELECT snapshot_id, snapshot_hash, line_count, stat_key FROM file_snapshots WHERE path = ?",
    )
    .all(canonicalPath) as unknown as SnapshotRow[];
}

/** Snapshot `snapshot_hash` of the file the read just materialized or adopted. */
function hashRow(rows: readonly SnapshotRow[], content: string): SnapshotRow | undefined {
  return rows.find((row) => row.snapshot_hash === snapshotHashFor(content));
}

describe("dsh read tool — ADR-0043 stat-identity adoption", () => {
  it("serves an unchanged re-read from the committed snapshot without re-materializing", async () => {
    const dir = await tempDir();
    const file = join(dir, "stable.txt");
    await writeFile(file, CONTENT_A, "utf-8");
    const { exec } = makeExec(dir);
    const canonicalPath = await resolveTarget(file);
    const key = statKeyOf(await stat(canonicalPath));

    const first = (await tool.execute({ path: "stable.txt" }, exec)) as { text: string };
    const firstAnchors = anchorHashes(first.text);
    expect(firstAnchors).toHaveLength(4);

    const rowsAfterFirst = await snapshotRows(canonicalPath);
    expect(rowsAfterFirst).toHaveLength(1);
    expect(rowsAfterFirst[0]?.snapshot_hash).toBe(snapshotHashFor(CONTENT_A));
    expect(rowsAfterFirst[0]?.stat_key).toBe(key);
    expect((await findStatSnapshotFor(canonicalPath, key))?.snapshotHash).toBe(
      snapshotHashFor(CONTENT_A),
    );

    // The adoption seam: the second read adopts, so nothing is materialized.
    vi.mocked(adoptStatSnapshotFor).mockClear();
    vi.mocked(upsertSnapshotsFor).mockClear();
    const second = (await tool.execute({ path: "stable.txt" }, exec)) as { text: string };

    expect(second.text).toBe(first.text);
    expect(anchorHashes(second.text)).toEqual(firstAnchors);
    expect(vi.mocked(adoptStatSnapshotFor)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(adoptStatSnapshotFor)).toHaveBeenCalledWith(
      expect.objectContaining({ statKey: key, snapshotHash: snapshotHashFor(CONTENT_A) }),
      expect.anything(),
    );
    expect(vi.mocked(upsertSnapshotsFor)).not.toHaveBeenCalled();
    expect(await snapshotRows(canonicalPath)).toHaveLength(1);
  });

  it("re-materializes and re-stamps the identity when the file is touched", async () => {
    const dir = await tempDir();
    const file = join(dir, "touched.txt");
    await writeFile(file, CONTENT_A, "utf-8");
    const { exec } = makeExec(dir);
    const canonicalPath = await resolveTarget(file);

    const first = (await tool.execute({ path: "touched.txt" }, exec)) as { text: string };
    const before = (await snapshotRows(canonicalPath))[0];
    expect(before?.stat_key).toBeDefined();

    await utimes(canonicalPath, new Date(), new Date(Date.now() + 5_000));
    const touchedKey = statKeyOf(await stat(canonicalPath));
    expect(touchedKey).not.toBe(before?.stat_key);
    // The old identity no longer names this file version, so the stat path cannot adopt.
    expect(await findStatSnapshotFor(canonicalPath, touchedKey)).toBeUndefined();

    const second = (await tool.execute({ path: "touched.txt" }, exec)) as { text: string };
    expect(second.text).toBe(first.text);
    expect(anchorHashes(second.text)).toEqual(anchorHashes(first.text));

    // The content-hash fallback stamped the observed identity: the next read adopts.
    const rows = await snapshotRows(canonicalPath);
    expect(rows).toHaveLength(1);
    expect(hashRow(rows, CONTENT_A)?.stat_key).toBe(touchedKey);

    const store = await loadHashStore();
    const prepared = await prepareFile("touched.txt", dir, {
      store,
      noPersist: true,
      render: "served",
    });
    expect(prepared.statAdoption?.snapshotHash).toBe(snapshotHashFor(CONTENT_A));
  });

  it("falls back to the content hash when a forged identity matches older bytes", async () => {
    const dir = await tempDir();
    const file = join(dir, "lying.txt");
    await writeFile(file, CONTENT_A, "utf-8");
    const { exec } = makeExec(dir);
    const canonicalPath = await resolveTarget(file);
    const before = await stat(canonicalPath);

    const first = (await tool.execute({ path: "lying.txt" }, exec)) as { text: string };
    const anchorsA = anchorHashes(first.text);
    expect(anchorsA).toHaveLength(4);

    // Same size, same mtime (only ctime moved, which a stat lookup would miss);
    // forge the missing increment by stamping the OLD snapshot with the file's
    // current identity. The canon check is now the only thing between the stale
    // snapshot and a wrong page.
    await writeFile(file, CONTENT_B, "utf-8");
    await utimes(canonicalPath, before.atime, before.mtime);
    const lyingKey = statKeyOf(await stat(canonicalPath));
    const store = await loadHashStore();
    store.db
      .prepare("UPDATE file_snapshots SET stat_key = ? WHERE path = ? AND snapshot_hash = ?")
      .run(lyingKey, canonicalPath, snapshotHashFor(CONTENT_A));

    const second = (await tool.execute({ path: "lying.txt" }, exec)) as { text: string };
    const anchorsB = anchorHashes(second.text);

    expect(second.text).toContain("alphA");
    expect(anchorsB).not.toEqual(anchorsA);
    expect(anchorsB).toHaveLength(4);
    expect(second.text).not.toContain("bravo");

    // The fallback materialized B and stamped the identity it observed, so the
    // next read is fast instead of lying again.
    const rows = await snapshotRows(canonicalPath);
    expect(hashRow(rows, CONTENT_B)?.stat_key).toBe(lyingKey);
    expect((await findStatSnapshotFor(canonicalPath, lyingKey))?.snapshotHash).toBe(
      snapshotHashFor(CONTENT_B),
    );
  });
});
