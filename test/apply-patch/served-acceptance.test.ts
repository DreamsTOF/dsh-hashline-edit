/**
 * Spec §10 bullet 5 — served-anchor validation.
 *
 * An anchor that was never served, one that was superseded, and one served for
 * another file must each be refused, with the target file's current anchored
 * rows served back so the retry needs no `read`.
 *
 * @module dsh-hashline-edit/test/apply-patch/served-acceptance
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { shutdownHashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import {
  captureRefusal,
  makeApplyContext,
  makeApplyPatchTool,
  makeWorkspace,
  serveFile,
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

describe("apply_patch served acceptance — stale, unknown and foreign anchors", () => {
  it("rejects an anchor never served to this session and serves the file rows", async () => {
    const cwd = await workspace("ap4-served-unknown-");
    const original = "alpha\nbeta\n";
    await writeFile(join(cwd, "file.txt"), original, "utf-8");
    // Read in a DIFFERENT session: the anchor value exists, but this session was never served it.
    const foreignRows = await serveFile(cwd, "some-other-session", "file.txt");
    const anchor = foreignRows[1]!.hash;
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: file.txt",
      `@@${anchor}`,
      "+BETA",
      "*** End Patch",
    ].join("\n");
    const ctx = makeApplyContext(cwd, "served-unknown");

    const planned = await tool.plan(patch, ctx);
    expect(planned.ok).toBe(false);
    if (!planned.ok) {
      expect(["E_STALE_ANCHOR", "E_UNKNOWN_ANCHOR"]).toContain(planned.problems[0]?.code);
    }

    const refusal = await captureRefusal(() => tool.execute(patch, ctx));
    expect(["E_STALE_ANCHOR", "E_UNKNOWN_ANCHOR"]).toContain(refusal.code);
    expect(refusal.text).toMatch(/[A-Za-z0-9]{4}│alpha/u);
    expect(refusal.text).toMatch(/[A-Za-z0-9]{4}│beta/u);
    expect(await readFile(join(cwd, "file.txt"), "utf-8")).toBe(original);
  });

  it("rejects a superseded anchor and serves the current rows", async () => {
    const cwd = await workspace("ap4-served-stale-");
    await writeFile(join(cwd, "file.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const rows = await serveFile(cwd, "served-stale", "file.txt");
    const staleAnchor = rows[1]!.hash;
    const tool = makeApplyPatchTool();
    const ctx = makeApplyContext(cwd, "served-stale");

    const firstPatch = [
      "*** Begin Patch",
      "*** Update File: file.txt",
      `@@${staleAnchor}`,
      "+BETA",
      "*** End Patch",
    ].join("\n");
    await tool.execute(firstPatch, ctx);

    const secondPatch = [
      "*** Begin Patch",
      "*** Update File: file.txt",
      `@@${staleAnchor}`,
      "+BETA2",
      "*** End Patch",
    ].join("\n");

    const planned = await tool.plan(secondPatch, ctx);
    expect(planned.ok).toBe(false);
    if (!planned.ok) {
      const code = planned.problems[0]?.code;
      expect(["E_STALE_ANCHOR", "E_TARGET_LOST"]).toContain(code);
    }

    const refusal = await captureRefusal(() => tool.execute(secondPatch, ctx));
    expect(["E_STALE_ANCHOR", "E_TARGET_LOST"]).toContain(refusal.code);
    expect(refusal.text).toMatch(/[A-Za-z0-9]{4}│BETA/u);
    expect(await readFile(join(cwd, "file.txt"), "utf-8")).toBe("alpha\nBETA\ngamma\n");
  });

  it("rejects an anchor served for another file and serves the target rows", async () => {
    const cwd = await workspace("ap4-served-foreign-");
    await writeFile(join(cwd, "a.txt"), "only in a\n", "utf-8");
    const originalB = "other file\n";
    await writeFile(join(cwd, "b.txt"), originalB, "utf-8");
    const aRows = await serveFile(cwd, "served-foreign", "a.txt");
    const anchorFromA = aRows[0]!.hash;
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: b.txt",
      `@@${anchorFromA}`,
      "+CHANGED",
      "*** End Patch",
    ].join("\n");
    const ctx = makeApplyContext(cwd, "served-foreign");

    const planned = await tool.plan(patch, ctx);
    expect(planned.ok).toBe(false);
    if (!planned.ok) {
      const code = planned.problems[0]?.code;
      expect(["E_STALE_ANCHOR", "E_FOREIGN_ANCHOR", "E_UNKNOWN_ANCHOR"]).toContain(code);
    }

    const refusal = await captureRefusal(() => tool.execute(patch, ctx));
    expect(["E_STALE_ANCHOR", "E_FOREIGN_ANCHOR", "E_UNKNOWN_ANCHOR"]).toContain(refusal.code);
    expect(refusal.text).toMatch(/[A-Za-z0-9]{4}│other file/u);
    expect(await readFile(join(cwd, "b.txt"), "utf-8")).toBe(originalB);
  });
});
