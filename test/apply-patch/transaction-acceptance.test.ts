/**
 * Spec §10 bullet 6 — transaction, undo and move-failure acceptance.
 *
 * Every failure path is checked by a recursive byte snapshot of the workspace:
 * plan-time rejection and commit-time rollback both leave the directory
 * byte-identical. Undo must revert every member of one batch (edits, add,
 * delete and move) in a single call.
 *
 * @module dsh-hashline-edit/test/apply-patch/transaction-acceptance
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { commitPlan } from "../../src/apply-patch/commit.js";
import { executeUndoLastEdit } from "../../src/edit-undo.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import {
  captureRefusal,
  makeApplyContext,
  makeApplyPatchTool,
  makeWorkspace,
  pathExists,
  snapshotTree,
} from "./acceptance-helpers.js";

const roots: string[] = [];

async function workspace(prefix: string): Promise<string> {
  const dir = await makeWorkspace(prefix);
  roots.push(dir);
  return dir;
}

beforeAll(async () => {
  await initHasher();
});

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

/** A mixed batch touching all four lifecycle actions. */
const MIXED_BATCH = [
  "*** Begin Patch",
  "*** Update File: a.txt",
  "@@",
  "-two",
  "+TWO",
  "*** Add File: created.txt",
  "+created",
  "*** Delete File: gone.txt",
  "*** Update File: old.txt",
  "*** Move to: renamed.txt",
  "*** End Patch",
].join("\n");

async function seedMixed(cwd: string): Promise<void> {
  await writeFile(join(cwd, "a.txt"), "one\ntwo\nthree\n", "utf-8");
  await writeFile(join(cwd, "gone.txt"), "delete me\n", "utf-8");
  await writeFile(join(cwd, "old.txt"), "old content\n", "utf-8");
}

describe("apply_patch transaction acceptance", () => {
  it("leaves the disk byte-identical when one plan member fails resolution", async () => {
    const cwd = await workspace("ap4-tx-planfail-");
    await writeFile(join(cwd, "a.txt"), "one\ntwo\n", "utf-8");
    await writeFile(join(cwd, "b.txt"), "x\ny\nx\n", "utf-8");
    const before = await snapshotTree(cwd);
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-one",
      "+ONE",
      "*** Update File: b.txt",
      "@@",
      "-x",
      "+X",
      "*** End Patch",
    ].join("\n");
    const ctx = makeApplyContext(cwd, "tx-planfail");

    const refusal = await captureRefusal(() => tool.execute(patch, ctx));

    expect(refusal.code).toBe("E_UNIQUE_MATCH");
    expect(await snapshotTree(cwd)).toEqual(before);
  });

  it("rolls back every member when a commit fails between writes", async () => {
    const cwd = await workspace("ap4-tx-rollback-");
    await seedMixed(cwd);
    const before = await snapshotTree(cwd);
    const tool = makeApplyPatchTool();
    const ctx = makeApplyContext(cwd, "tx-rollback");
    const planned = await tool.plan(MIXED_BATCH, ctx);
    if (!planned.ok) throw new Error(`plan must succeed: ${JSON.stringify(planned.problems)}`);
    const store = await loadHashStore();

    const committed = await commitPlan(planned.plan, {
      cwd,
      sessionKey: ctx.sessionKey,
      store,
      onBetweenWrites: () => {
        throw new Error("acceptance-injected commit failure");
      },
    });

    expect(committed.ok).toBe(false);
    if (!committed.ok) {
      expect(committed.failure.changedNothing).toBe(true);
      expect(committed.failure.problems.length).toBeGreaterThan(0);
    }
    expect(await snapshotTree(cwd)).toEqual(before);
    expect(await pathExists(join(cwd, "created.txt"))).toBe(false);
    expect(await readFile(join(cwd, "gone.txt"), "utf-8")).toBe("delete me\n");
    expect(await readFile(join(cwd, "old.txt"), "utf-8")).toBe("old content\n");
    expect(await pathExists(join(cwd, "renamed.txt"))).toBe(false);
  });

  it("undo reverts every member of one mixed batch in a single call", async () => {
    const cwd = await workspace("ap4-tx-undo-");
    await seedMixed(cwd);
    const before = await snapshotTree(cwd);
    const tool = makeApplyPatchTool();
    const ctx = makeApplyContext(cwd, "tx-undo");

    await tool.execute(MIXED_BATCH, ctx);
    expect(await readFile(join(cwd, "a.txt"), "utf-8")).toBe("one\nTWO\nthree\n");
    expect(await readFile(join(cwd, "created.txt"), "utf-8")).toBe("created\n");
    expect(await pathExists(join(cwd, "gone.txt"))).toBe(false);
    expect(await pathExists(join(cwd, "old.txt"))).toBe(false);
    expect(await readFile(join(cwd, "renamed.txt"), "utf-8")).toBe("old content\n");

    const undone = await executeUndoLastEdit(
      { path: "a.txt" },
      { cwd, sessionManager: { getSessionId: () => ctx.sessionKey } },
      { withFileMutationQueue: (_path, run) => run() },
    );

    expect(undone.isError).toBeFalsy();
    expect(await snapshotTree(cwd)).toEqual(before);
  });

  it("rejects a move onto an existing destination with no half state", async () => {
    const cwd = await workspace("ap4-tx-movefail-");
    await writeFile(join(cwd, "old.txt"), "old content\n", "utf-8");
    await writeFile(join(cwd, "taken.txt"), "existing destination\n", "utf-8");
    const before = await snapshotTree(cwd);
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: old.txt",
      "*** Move to: taken.txt",
      "*** End Patch",
    ].join("\n");
    const ctx = makeApplyContext(cwd, "tx-movefail");

    const refusal = await captureRefusal(() => tool.execute(patch, ctx));

    expect(refusal.code).toMatch(/^E_/);
    expect(await snapshotTree(cwd)).toEqual(before);
    expect(await readFile(join(cwd, "old.txt"), "utf-8")).toBe("old content\n");
    expect(await readFile(join(cwd, "taken.txt"), "utf-8")).toBe("existing destination\n");
  });
});
