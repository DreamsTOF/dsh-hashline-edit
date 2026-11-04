/**
 * Spec §10 bullet 1 — every Codex syntax construct has an acceptance test:
 * Add / Update / Delete / Move / multi-hunk / `@@` / `@@ context` / `*** End of File`.
 *
 * Every case drives the public `createApplyPatchTool()` seam over real temp files.
 *
 * @module dsh-hashline-edit/test/apply-patch/grammar-acceptance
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
  pathExists,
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

describe("apply_patch grammar acceptance — Codex constructs", () => {
  it("applies *** Add File: creating a nested path with LF-terminated content", async () => {
    const cwd = await workspace("ap4-grammar-add-");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Add File: src/new.ts",
      "+export const x = 1;",
      "+export const y = 2;",
      "*** End Patch",
    ].join("\n");

    const result = await tool.execute(patch, makeApplyContext(cwd, "grammar-add"));

    expect(await readFile(join(cwd, "src", "new.ts"), "utf-8")).toBe(
      "export const x = 1;\nexport const y = 2;\n",
    );
    expect(result.details.files).toContainEqual(
      expect.objectContaining({ status: "A", path: "src/new.ts" }),
    );
    expect(result.details.servedByPath.map((block) => block.path)).toContain("src/new.ts");
  });

  it("applies *** Update File with a bare @@ fragment hunk", async () => {
    const cwd = await workspace("ap4-grammar-update-");
    await writeFile(join(cwd, "a.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-beta",
      "+BETA",
      "*** End Patch",
    ].join("\n");

    const result = await tool.execute(patch, makeApplyContext(cwd, "grammar-update"));

    expect(await readFile(join(cwd, "a.txt"), "utf-8")).toBe("alpha\nBETA\ngamma\n");
    expect(result.details.files).toContainEqual(
      expect.objectContaining({ status: "M", path: "a.txt" }),
    );
  });

  it("applies *** Delete File", async () => {
    const cwd = await workspace("ap4-grammar-delete-");
    await writeFile(join(cwd, "gone.txt"), "to be deleted\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = ["*** Begin Patch", "*** Delete File: gone.txt", "*** End Patch"].join("\n");

    const result = await tool.execute(patch, makeApplyContext(cwd, "grammar-delete"));

    expect(await pathExists(join(cwd, "gone.txt"))).toBe(false);
    expect(result.details.files).toContainEqual(
      expect.objectContaining({ status: "D", path: "gone.txt" }),
    );
  });

  it("applies *** Update File + *** Move to as a pure rename", async () => {
    const cwd = await workspace("ap4-grammar-move-");
    await writeFile(join(cwd, "old.txt"), "moved bytes\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: old.txt",
      "*** Move to: renamed.txt",
      "*** End Patch",
    ].join("\n");

    const result = await tool.execute(patch, makeApplyContext(cwd, "grammar-move"));

    expect(await pathExists(join(cwd, "old.txt"))).toBe(false);
    expect(await readFile(join(cwd, "renamed.txt"), "utf-8")).toBe("moved bytes\n");
    expect(result.details.files).toContainEqual(
      expect.objectContaining({ status: "R", path: "renamed.txt", fromPath: "old.txt" }),
    );
  });

  it("applies multiple fragment hunks in one Update File", async () => {
    const cwd = await workspace("ap4-grammar-multihunk-");
    await writeFile(join(cwd, "multi.txt"), "aa\nbb\ncc\ndd\nee\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: multi.txt",
      "@@",
      "-aa",
      "+AA",
      "@@",
      "-cc",
      "+CC",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "grammar-multihunk"));

    expect(await readFile(join(cwd, "multi.txt"), "utf-8")).toBe("AA\nbb\nCC\ndd\nee\n");
  });

  it("resolves @@ <context> to the window after its unique hit", async () => {
    const cwd = await workspace("ap4-grammar-context-");
    await writeFile(join(cwd, "ctx.txt"), "header\nalpha\nbeta\ngamma\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: ctx.txt",
      "@@ alpha",
      "-beta",
      "+BETA",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "grammar-context"));

    expect(await readFile(join(cwd, "ctx.txt"), "utf-8")).toBe("header\nalpha\nBETA\ngamma\n");
  });

  it("pins a fragment hunk to the file tail with *** End of File", async () => {
    const cwd = await workspace("ap4-grammar-eof-");
    await writeFile(join(cwd, "eof.txt"), "tail\nlast\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: eof.txt",
      "@@",
      "-last",
      "+LAST",
      "*** End of File",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "grammar-eof"));

    expect(await readFile(join(cwd, "eof.txt"), "utf-8")).toBe("tail\nLAST\n");
  });

  it("rejects an End of File hunk whose old line does not end the file", async () => {
    const cwd = await workspace("ap4-grammar-eof-miss-");
    await writeFile(join(cwd, "eof.txt"), "last\nmiddle\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: eof.txt",
      "@@",
      "-last",
      "+LAST",
      "*** End of File",
      "*** End Patch",
    ].join("\n");

    const refusal = await captureRefusal(() =>
      tool.execute(patch, makeApplyContext(cwd, "grammar-eof-miss")),
    );

    expect(refusal.code).toMatch(/^E_/);
    expect(refusal.text).toContain("eof.txt");
    expect(await readFile(join(cwd, "eof.txt"), "utf-8")).toBe("last\nmiddle\n");
  });
  it("applies *** Move to plus a text hunk in one Update File block", async () => {
    const cwd = await workspace("ap4-grammar-move-edit-");
    await writeFile(join(cwd, "old.txt"), "old\nkeep\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: old.txt",
      "*** Move to: renamed.txt",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "grammar-move-edit"));

    expect(await pathExists(join(cwd, "old.txt"))).toBe(false);
    expect(await readFile(join(cwd, "renamed.txt"), "utf-8")).toBe("new\nkeep\n");
  });
});
