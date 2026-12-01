/**
 * Spec §10 bullet 7 — success returns the new anchors, and those anchors are
 * immediately usable by a second call with no `read` in between.
 *
 * @module dsh-hashline-edit/test/apply-patch/serve-chain-acceptance
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { shutdownHashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import {
  anchorRows,
  makeApplyContext,
  makeApplyPatchTool,
  makeWorkspace,
  resultText,
  servedBlockFor,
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

describe("apply_patch acceptance — fresh-anchor serve chain", () => {
  it("returns the changed lines' new anchors and accepts them on the next call without a read", async () => {
    const cwd = await workspace("ap4-chain-");
    await writeFile(join(cwd, "chain.txt"), "alpha\nbeta\ngamma\ndelta\n", "utf-8");
    const tool = makeApplyPatchTool();
    const ctx = makeApplyContext(cwd, "chain");

    const firstPatch = [
      "*** Begin Patch",
      "*** Update File: chain.txt",
      "@@",
      "-beta",
      "+BETA",
      "@@",
      "-delta",
      "+DELTA",
      "*** End Patch",
    ].join("\n");
    const first = await tool.execute(firstPatch, ctx);

    const block = servedBlockFor(first, "chain.txt");
    expect(block.rows.length).toBeGreaterThanOrEqual(2);
    const rows = anchorRows(block.text);
    expect(rows.map((row) => row.content)).toEqual(expect.arrayContaining(["BETA", "DELTA"]));
    // The model-facing text carries the same anchor rows the details block does.
    expect(anchorRows(resultText(first)).length).toBeGreaterThanOrEqual(2);
    expect(resultText(first)).toContain("M chain.txt");

    const betaAnchor = rows.find((row) => row.content === "BETA")?.hash;
    const deltaAnchor = rows.find((row) => row.content === "DELTA")?.hash;
    expect(betaAnchor).toMatch(/^[A-Za-z0-9]{4}$/);
    expect(deltaAnchor).toMatch(/^[A-Za-z0-9]{4}$/);

    // No read/serve call between the two applies: these anchors came from the result alone.
    const secondPatch = [
      "*** Begin Patch",
      "*** Update File: chain.txt",
      `@@${betaAnchor!}`,
      "+BETA2",
      `@@${deltaAnchor!}`,
      "+DELTA2",
      "*** End Patch",
    ].join("\n");
    await tool.execute(secondPatch, ctx);

    expect(await readFile(join(cwd, "chain.txt"), "utf-8")).toBe("alpha\nBETA2\ngamma\nDELTA2\n");
  });
});
