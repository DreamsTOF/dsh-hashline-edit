/**
 * Spec §10 bullets 2–3 — identity mode and reference hunks.
 *
 * Covered here: `@@<a>` / `@@<a>-<b>` replacement, pure deletion, multiple
 * identity hunks, cross-file Copy, cross-file Cut, the `@@` space rule (both
 * forms coexisting in one patch), and the confirmed grammar rule that a
 * Copy/Cut hunk accepts only identity-mode addressing.
 *
 * @module dsh-hashline-edit/test/apply-patch/identity-acceptance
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

describe("apply_patch identity acceptance — @@<a> and @@<a>-<b>", () => {
  it("replaces one line with @@<a>", async () => {
    const cwd = await workspace("ap4-id-replace-");
    await writeFile(join(cwd, "id.txt"), "alpha\nbeta\ngamma\ndelta\n", "utf-8");
    const rows = await serveFile(cwd, "id-replace", "id.txt");
    const tool = makeApplyPatchTool();

    const patch = [
      "*** Begin Patch",
      "*** Update File: id.txt",
      `@@${hashAt(rows, 1)}`,
      "+BETA",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "id-replace"));

    expect(await readFile(join(cwd, "id.txt"), "utf-8")).toBe("alpha\nBETA\ngamma\ndelta\n");
  });

  it("replaces a closed span with @@<a>-<b>", async () => {
    const cwd = await workspace("ap4-id-span-");
    await writeFile(join(cwd, "id.txt"), "alpha\nbeta\ngamma\ndelta\n", "utf-8");
    const rows = await serveFile(cwd, "id-span", "id.txt");
    const tool = makeApplyPatchTool();

    const patch = [
      "*** Begin Patch",
      "*** Update File: id.txt",
      `@@${hashAt(rows, 1)}-${hashAt(rows, 2)}`,
      "+X",
      "+Y",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "id-span"));

    expect(await readFile(join(cwd, "id.txt"), "utf-8")).toBe("alpha\nX\nY\ndelta\n");
  });

  it("deletes a span when the identity hunk has an empty body", async () => {
    const cwd = await workspace("ap4-id-delete-");
    await writeFile(join(cwd, "id.txt"), "alpha\nbeta\ngamma\ndelta\n", "utf-8");
    const rows = await serveFile(cwd, "id-delete", "id.txt");
    const tool = makeApplyPatchTool();

    const patch = [
      "*** Begin Patch",
      "*** Update File: id.txt",
      `@@${hashAt(rows, 1)}-${hashAt(rows, 2)}`,
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "id-delete"));

    expect(await readFile(join(cwd, "id.txt"), "utf-8")).toBe("alpha\ndelta\n");
  });

  it("applies multiple identity hunks in one Update File", async () => {
    const cwd = await workspace("ap4-id-multi-");
    await writeFile(join(cwd, "id.txt"), "alpha\nbeta\ngamma\ndelta\n", "utf-8");
    const rows = await serveFile(cwd, "id-multi", "id.txt");
    const tool = makeApplyPatchTool();

    const patch = [
      "*** Begin Patch",
      "*** Update File: id.txt",
      `@@${hashAt(rows, 0)}`,
      "+ALPHA",
      `@@${hashAt(rows, 3)}`,
      "+DELTA",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "id-multi"));

    expect(await readFile(join(cwd, "id.txt"), "utf-8")).toBe("ALPHA\nbeta\ngamma\nDELTA\n");
  });

  it("copies a served source span into an identity target span", async () => {
    const cwd = await workspace("ap4-id-copy-");
    await writeFile(join(cwd, "src.txt"), "one\ntwo\nthree\n", "utf-8");
    await writeFile(join(cwd, "dest.txt"), "A\nB\nC\n", "utf-8");
    const sourceRows = await serveFile(cwd, "id-copy", "src.txt");
    const destRows = await serveFile(cwd, "id-copy", "dest.txt");
    const tool = makeApplyPatchTool();

    const patch = [
      "*** Begin Patch",
      "*** Update File: dest.txt",
      `@@${hashAt(destRows, 1)}`,
      `*** Copy From: src.txt ${hashAt(sourceRows, 0)}-${hashAt(sourceRows, 1)}`,
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "id-copy"));

    expect(await readFile(join(cwd, "dest.txt"), "utf-8")).toBe("A\none\ntwo\nC\n");
    expect(await readFile(join(cwd, "src.txt"), "utf-8")).toBe("one\ntwo\nthree\n");
  });

  it("cuts a served source span into an identity target span and removes it from the source", async () => {
    const cwd = await workspace("ap4-id-cut-");
    await writeFile(join(cwd, "src.txt"), "one\ntwo\nthree\n", "utf-8");
    await writeFile(join(cwd, "dest.txt"), "A\nB\nC\n", "utf-8");
    const sourceRows = await serveFile(cwd, "id-cut", "src.txt");
    const destRows = await serveFile(cwd, "id-cut", "dest.txt");
    const tool = makeApplyPatchTool();

    const patch = [
      "*** Begin Patch",
      "*** Update File: dest.txt",
      `@@${hashAt(destRows, 1)}`,
      `*** Cut From: src.txt ${hashAt(sourceRows, 0)}-${hashAt(sourceRows, 1)}`,
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "id-cut"));

    expect(await readFile(join(cwd, "dest.txt"), "utf-8")).toBe("A\none\ntwo\nC\n");
    expect(await readFile(join(cwd, "src.txt"), "utf-8")).toBe("three\n");
  });

  it("keeps @@ context and @@<a> identity hunks in one patch", async () => {
    const cwd = await workspace("ap4-id-space-");
    await writeFile(join(cwd, "mix.txt"), "ctx\nalpha\nbeta\n", "utf-8");
    const rows = await serveFile(cwd, "id-space", "mix.txt");
    const tool = makeApplyPatchTool();

    const patch = [
      "*** Begin Patch",
      "*** Update File: mix.txt",
      "@@ ctx",
      "-alpha",
      "+ALPHA",
      `@@${hashAt(rows, 2)}`,
      "+BETA",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "id-space"));

    expect(await readFile(join(cwd, "mix.txt"), "utf-8")).toBe("ctx\nALPHA\nBETA\n");
  });

  it("rejects Copy/Cut hunks addressed in fragment mode with E_PATCH_SYNTAX", async () => {
    const cwd = await workspace("ap4-id-ref-syntax-");
    await writeFile(join(cwd, "src.txt"), "one\ntwo\n", "utf-8");
    await writeFile(join(cwd, "dest.txt"), "A\nB\nC\n", "utf-8");
    const sourceRows = await serveFile(cwd, "id-ref-syntax", "src.txt");
    const tool = makeApplyPatchTool();
    const span = `${hashAt(sourceRows, 0)}-${hashAt(sourceRows, 1)}`;

    for (const address of ["@@", "@@ B"]) {
      const patch = [
        "*** Begin Patch",
        "*** Update File: dest.txt",
        address,
        `*** Copy From: src.txt ${span}`,
        "*** End Patch",
      ].join("\n");

      const planned = await tool.plan(patch, makeApplyContext(cwd, "id-ref-syntax"));
      expect(planned.ok, `fragment-mode Copy with ${address} must not plan`).toBe(false);
      if (!planned.ok) {
        const syntax = planned.problems.find((problem) => problem.code === "E_PATCH_SYNTAX");
        expect(syntax, `expected E_PATCH_SYNTAX for ${address}`).toBeDefined();
        expect(syntax?.patchLine).toBeGreaterThan(0);
      }

      const refusal = await captureRefusal(() =>
        tool.execute(patch, makeApplyContext(cwd, "id-ref-syntax")),
      );
      expect(refusal.code).toBe("E_PATCH_SYNTAX");
    }

    expect(await readFile(join(cwd, "dest.txt"), "utf-8")).toBe("A\nB\nC\n");
  });
});
