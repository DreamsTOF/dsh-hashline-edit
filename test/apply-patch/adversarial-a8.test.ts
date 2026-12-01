/**
 * A8 adversarial acceptance — the scenarios the spec's happy-path matrix does
 * not spell out: complex multi-file batches, duplicate lines, external edits
 * before/inside the target, deleted targets, continue-editing a file created by
 * apply_patch, Copy/Cut with undo, and reject-and-serve retries.
 *
 * Drives only the public `createApplyPatchTool()` seam over real temp files and
 * the production read tool; no product module is stubbed.
 *
 * The four A8 repair guards (F1 fragment body context lines are preserved, F2
 * rejection-served anchors are leased) are ordinary `it` cases: they guard the
 * fixes recorded in `docs/apply-patch-v4-a8-verification.md`.
 *
 * @module dsh-hashline-edit/test/apply-patch/adversarial-a8
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { shutdownHashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import {
  anchorRows,
  captureRefusal,
  makeApplyContext,
  makeApplyPatchTool,
  makeWorkspace,
  pathExists,
  serveFile,
  snapshotTree,
  type AnchorRow,
} from "./acceptance-helpers.js";

const roots: string[] = [];

async function workspace(prefix: string): Promise<string> {
  const dir = await makeWorkspace(prefix);
  roots.push(dir);
  return dir;
}

function hashAt(rows: readonly AnchorRow[], index: number): string {
  const row = rows[index];
  if (row === undefined) throw new Error(`no anchor at index ${index} (rows: ${rows.length})`);
  return row.hash;
}

beforeAll(async () => {
  await initHasher();
});

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

describe("apply_patch A8 adversarial acceptance", () => {
  it("commits one multi-file batch mixing fragment/identity/Copy/Add/Delete/Move, then undo reverts all", async () => {
    const cwd = await workspace("ap4-adv-mixed-");
    await writeFile(join(cwd, "a.txt"), "one\ntwo\nthree\n", "utf-8");
    await writeFile(join(cwd, "src.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    await writeFile(join(cwd, "dest.txt"), "A\nB\nC\n", "utf-8");
    await writeFile(join(cwd, "gone.txt"), "bye\n", "utf-8");
    await writeFile(join(cwd, "old.txt"), "old\n", "utf-8");
    const before = await snapshotTree(cwd);
    const srcRows = await serveFile(cwd, "adv-mixed", "src.txt");
    const destRows = await serveFile(cwd, "adv-mixed", "dest.txt");
    const tool = makeApplyPatchTool();
    const ctx = makeApplyContext(cwd, "adv-mixed");
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-two",
      "+TWO",
      "*** Update File: dest.txt",
      `@@${hashAt(destRows, 1)}`,
      `*** Copy From: src.txt ${hashAt(srcRows, 0)}-${hashAt(srcRows, 1)}`,
      "*** Add File: added.txt",
      "+new",
      "*** Delete File: gone.txt",
      "*** Update File: old.txt",
      "*** Move to: moved.txt",
      "*** Update File: src.txt",
      `@@${hashAt(srcRows, 2)}`,
      "+GAMMA2",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, ctx);

    expect(await readFile(join(cwd, "a.txt"), "utf-8")).toBe("one\nTWO\nthree\n");
    expect(await readFile(join(cwd, "dest.txt"), "utf-8")).toBe("A\nalpha\nbeta\nC\n");
    expect(await readFile(join(cwd, "added.txt"), "utf-8")).toBe("new\n");
    expect(await pathExists(join(cwd, "gone.txt"))).toBe(false);
    expect(await pathExists(join(cwd, "old.txt"))).toBe(false);
    expect(await readFile(join(cwd, "moved.txt"), "utf-8")).toBe("old\n");
    expect(await readFile(join(cwd, "src.txt"), "utf-8")).toBe("alpha\nbeta\nGAMMA2\n");

    const { executeUndoLastEdit } = await import("../../src/edit-undo.js");
    const undone = await executeUndoLastEdit(
      { path: "a.txt" },
      { cwd, sessionManager: { getSessionId: () => ctx.sessionKey } },
      { withFileMutationQueue: (_path, run) => run() },
    );
    expect(undone.isError).toBeFalsy();
    expect(await snapshotTree(cwd)).toEqual(before);
  });

  it("uses a repeated-line sequence to disambiguate duplicate lines", async () => {
    const cwd = await workspace("ap4-adv-duplicate-");
    await writeFile(join(cwd, "dup.txt"), "start\nsame\nsame\nend\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: dup.txt",
      "@@ start",
      " same",
      "-same",
      "+SAME",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "adv-duplicate"));

    expect(await readFile(join(cwd, "dup.txt"), "utf-8")).toBe("start\nsame\nSAME\nend\n");
  });

  it("keeps a later served anchor usable when only earlier text changed externally", async () => {
    const cwd = await workspace("ap4-adv-external-before-");
    await writeFile(join(cwd, "file.txt"), "one\ntwo\nthree\nfour\n", "utf-8");
    const rows = await serveFile(cwd, "adv-external-before", "file.txt");
    // External writer changes ONLY line 1; line 3's served identity is untouched.
    await writeFile(join(cwd, "file.txt"), "ONE\ntwo\nthree\nfour\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: file.txt",
      `@@${hashAt(rows, 2)}`,
      "+THREE",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "adv-external-before"));

    expect(await readFile(join(cwd, "file.txt"), "utf-8")).toBe("ONE\ntwo\nTHREE\nfour\n");
  });

  it("rejects after an external change to the target line and serves rows that a retry can use", async () => {
    const cwd = await workspace("ap4-adv-external-target-");
    await writeFile(join(cwd, "file.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const rows = await serveFile(cwd, "adv-external-target", "file.txt");
    const stale = hashAt(rows, 1);
    // External writer changes the very line the anchor names.
    await writeFile(join(cwd, "file.txt"), "alpha\nBETA\ngamma\n", "utf-8");
    const tool = makeApplyPatchTool();
    const ctx = makeApplyContext(cwd, "adv-external-target");
    const patch = [
      "*** Begin Patch",
      "*** Update File: file.txt",
      `@@${stale}`,
      "+BETA2",
      "*** End Patch",
    ].join("\n");

    const refusal = await captureRefusal(() => tool.execute(patch, ctx));
    expect(refusal.code).toMatch(/^E_/);
    expect(refusal.text).toMatch(/[A-Za-z0-9]{4}│BETA/u);
    expect(await readFile(join(cwd, "file.txt"), "utf-8")).toBe("alpha\nBETA\ngamma\n");

    // Retry with the served anchor of the CURRENT line 2, no read in between.
    const currentRows = anchorRows(refusal.servedBlock);
    const betaAnchor = currentRows.find((row) => row.content === "BETA")?.hash;
    expect(betaAnchor).toMatch(/^[A-Za-z0-9]{4}$/);
    const retry = [
      "*** Begin Patch",
      "*** Update File: file.txt",
      `@@${betaAnchor!}`,
      "+BETA2",
      "*** End Patch",
    ].join("\n");
    await tool.execute(retry, ctx);
    expect(await readFile(join(cwd, "file.txt"), "utf-8")).toBe("alpha\nBETA2\ngamma\n");
  });

  it("rejects a target deleted outside the session and leaves the workspace unchanged", async () => {
    const cwd = await workspace("ap4-adv-deleted-target-");
    await writeFile(join(cwd, "victim.txt"), "alpha\nbeta\n", "utf-8");
    const rows = await serveFile(cwd, "adv-deleted-target", "victim.txt");
    await rm(join(cwd, "victim.txt"));
    const before = await snapshotTree(cwd);
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: victim.txt",
      `@@${hashAt(rows, 1)}`,
      "+BETA",
      "*** End Patch",
    ].join("\n");

    const refusal = await captureRefusal(() =>
      tool.execute(patch, makeApplyContext(cwd, "adv-deleted-target")),
    );

    expect(refusal.code).toBe("E_NOT_FOUND");
    expect(await snapshotTree(cwd)).toEqual(before);
  });

  it("continues editing a file created by apply_patch using the returned anchors without a read", async () => {
    const cwd = await workspace("ap4-adv-new-file-");
    const tool = makeApplyPatchTool();
    const ctx = makeApplyContext(cwd, "adv-new-file");
    const addResult = await tool.execute(
      ["*** Begin Patch", "*** Add File: created.txt", "+alpha", "+beta", "*** End Patch"].join(
        "\n",
      ),
      ctx,
    );
    const block = addResult.details.servedByPath.find((entry) => entry.path === "created.txt");
    expect(block).toBeDefined();
    const beta = anchorRows(block?.text ?? "").find((row) => row.content === "beta")?.hash;
    expect(beta).toMatch(/^[A-Za-z0-9]{4}$/);

    const second = [
      "*** Begin Patch",
      "*** Update File: created.txt",
      `@@${beta!}`,
      "+BETA",
      "*** End Patch",
    ].join("\n");
    await tool.execute(second, ctx);

    expect(await readFile(join(cwd, "created.txt"), "utf-8")).toBe("alpha\nBETA\n");
  });

  it("reverts a Cut From batch (destination + source deletion) with one undo", async () => {
    const cwd = await workspace("ap4-adv-cut-undo-");
    await writeFile(join(cwd, "src.txt"), "one\ntwo\nthree\n", "utf-8");
    await writeFile(join(cwd, "dest.txt"), "A\nB\nC\n", "utf-8");
    const before = await snapshotTree(cwd);
    const srcRows = await serveFile(cwd, "adv-cut-undo", "src.txt");
    const destRows = await serveFile(cwd, "adv-cut-undo", "dest.txt");
    const tool = makeApplyPatchTool();
    const ctx = makeApplyContext(cwd, "adv-cut-undo");
    const patch = [
      "*** Begin Patch",
      "*** Update File: dest.txt",
      `@@${hashAt(destRows, 1)}`,
      `*** Cut From: src.txt ${hashAt(srcRows, 0)}-${hashAt(srcRows, 1)}`,
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, ctx);
    expect(await readFile(join(cwd, "dest.txt"), "utf-8")).toBe("A\none\ntwo\nC\n");
    expect(await readFile(join(cwd, "src.txt"), "utf-8")).toBe("three\n");

    const { executeUndoLastEdit } = await import("../../src/edit-undo.js");
    const undone = await executeUndoLastEdit(
      { path: "dest.txt" },
      { cwd, sessionManager: { getSessionId: () => ctx.sessionKey } },
      { withFileMutationQueue: (_path, run) => run() },
    );
    expect(undone.isError).toBeFalsy();
    expect(await snapshotTree(cwd)).toEqual(before);
  });

  it("retries a rejected ambiguous patch using the served candidate anchor without a read", async () => {
    const cwd = await workspace("ap4-adv-reject-retry-");
    await writeFile(join(cwd, "config.txt"), "retries: 3\ntimeout: 30\nretries: 3\n", "utf-8");
    const tool = makeApplyPatchTool();
    const ctx = makeApplyContext(cwd, "adv-reject-retry");
    const ambiguous = [
      "*** Begin Patch",
      "*** Update File: config.txt",
      "@@",
      "-retries: 3",
      "+retries: 5",
      "*** End Patch",
    ].join("\n");

    const refusal = await captureRefusal(() => tool.execute(ambiguous, ctx));
    expect(refusal.code).toBe("E_UNIQUE_MATCH");
    // WHY: the candidate block lists occurrences in document order; this guard targets the second
    // WHY: occurrence, which is the line the expected result below replaces.
    const candidates = anchorRows(refusal.servedBlock).filter(
      (row) => row.content === "retries: 3",
    );
    const candidate = candidates.at(-1);
    expect(candidate?.hash).toMatch(/^[A-Za-z0-9]{4}$/);

    const retry = [
      "*** Begin Patch",
      "*** Update File: config.txt",
      `@@${candidate!.hash}`,
      "+retries: 5",
      "*** End Patch",
    ].join("\n");
    await tool.execute(retry, ctx);

    expect(await readFile(join(cwd, "config.txt"), "utf-8")).toBe(
      "retries: 3\ntimeout: 30\nretries: 5\n",
    );
  });
  it("preserves context lines in a fragment hunk body", async () => {
    const cwd = await workspace("ap4-adv-context-body-");
    await writeFile(join(cwd, "ctx.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: ctx.txt",
      "@@",
      " beta",
      "-gamma",
      "+GAMMA",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "adv-context-body"));

    expect(await readFile(join(cwd, "ctx.txt"), "utf-8")).toBe("alpha\nbeta\nGAMMA\n");
  });
});
