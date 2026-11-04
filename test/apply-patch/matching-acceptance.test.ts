/**
 * Spec §10 bullet 4 — unique content matching.
 *
 * Two candidates must reject with the candidate rows served back; one hit must
 * apply. The file also pins byte-exact matching (no whitespace normalization)
 * and the same-file overlap rejection from spec §5.6.
 *
 * @module dsh-hashline-edit/test/apply-patch/matching-acceptance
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
  if (row === undefined) throw new Error(`no anchor at index ${index}`);
  return row.hash;
}

beforeAll(async () => {
  await initHasher();
});

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

describe("apply_patch matching acceptance — unique hit", () => {
  it("rejects two candidate matches with E_UNIQUE_MATCH and serves both candidate lines", async () => {
    const cwd = await workspace("ap4-match-ambiguous-");
    const original = "retries: 3\ntimeout: 30\nretries: 3\n";
    await writeFile(join(cwd, "config.txt"), original, "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: config.txt",
      "@@",
      "-retries: 3",
      "+retries: 5",
      "*** End Patch",
    ].join("\n");
    const ctx = makeApplyContext(cwd, "match-ambiguous");

    const planned = await tool.plan(patch, ctx);

    expect(planned.ok).toBe(false);
    if (!planned.ok) {
      const problem = planned.problems.find((entry) => entry.code === "E_UNIQUE_MATCH");
      expect(problem, "ambiguous fragment match carries E_UNIQUE_MATCH").toBeDefined();
      expect(problem?.candidates?.map((candidate) => candidate.line)).toEqual([1, 3]);
      expect(problem?.candidates?.map((candidate) => candidate.text)).toEqual([
        "retries: 3",
        "retries: 3",
      ]);
      for (const candidate of problem?.candidates ?? []) {
        expect(candidate.hash).toMatch(/^[A-Za-z0-9]{4}$/);
      }
    }

    const refusal = await captureRefusal(() => tool.execute(patch, ctx));
    expect(refusal.code).toBe("E_UNIQUE_MATCH");
    // reject-and-serve: the message carries the file's current anchored rows.
    expect(refusal.text).toContain("retries: 3");
    expect(refusal.text).toMatch(/[A-Za-z0-9]{4}│retries: 3/u);
    expect(await readFile(join(cwd, "config.txt"), "utf-8")).toBe(original);
  });

  it("applies a fragment hunk whose old lines match exactly one place", async () => {
    const cwd = await workspace("ap4-match-unique-");
    await writeFile(join(cwd, "config.txt"), "retries: 3\ntimeout: 30\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: config.txt",
      "@@",
      "-retries: 3",
      "+retries: 5",
      "*** End Patch",
    ].join("\n");

    await tool.execute(patch, makeApplyContext(cwd, "match-unique"));

    expect(await readFile(join(cwd, "config.txt"), "utf-8")).toBe("retries: 5\ntimeout: 30\n");
  });

  it("matches byte-exactly and rejects a whitespace-different line", async () => {
    const cwd = await workspace("ap4-match-bytes-");
    const original = "a  b\nnext\n";
    await writeFile(join(cwd, "spaces.txt"), original, "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: spaces.txt",
      "@@",
      "-a b",
      "+a-b",
      "*** End Patch",
    ].join("\n");
    const ctx = makeApplyContext(cwd, "match-bytes");

    const refusal = await captureRefusal(() => tool.execute(patch, ctx));

    expect(refusal.code).toMatch(/^E_/);
    expect(refusal.text).toMatch(/[A-Za-z0-9]{4}│a  b/u);
    expect(await readFile(join(cwd, "spaces.txt"), "utf-8")).toBe(original);
  });

  it("rejects two hits for a @@ <context> anchor line", async () => {
    const cwd = await workspace("ap4-match-context-");
    await writeFile(join(cwd, "ctx.txt"), "beta\nalpha\nbeta\ngamma\n", "utf-8");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: ctx.txt",
      "@@ beta",
      "-gamma",
      "+GAMMA",
      "*** End Patch",
    ].join("\n");

    const planned = await tool.plan(patch, makeApplyContext(cwd, "match-context"));

    expect(planned.ok).toBe(false);
    if (!planned.ok) {
      const problem = planned.problems.find((entry) => entry.code === "E_UNIQUE_MATCH");
      expect(problem).toBeDefined();
      expect(problem?.candidates?.map((candidate) => candidate.line)).toEqual([1, 3]);
    }
  });

  it("rejects overlapping target spans in one file", async () => {
    const cwd = await workspace("ap4-match-overlap-");
    const original = "one\ntwo\nthree\nfour\n";
    await writeFile(join(cwd, "overlap.txt"), original, "utf-8");
    const rows = await serveFile(cwd, "match-overlap", "overlap.txt");
    const tool = makeApplyPatchTool();
    const patch = [
      "*** Begin Patch",
      "*** Update File: overlap.txt",
      `@@${hashAt(rows, 0)}-${hashAt(rows, 2)}`,
      "+FIRST",
      `@@${hashAt(rows, 1)}-${hashAt(rows, 3)}`,
      "+SECOND",
      "*** End Patch",
    ].join("\n");
    const ctx = makeApplyContext(cwd, "match-overlap");

    const planned = await tool.plan(patch, ctx);

    expect(planned.ok).toBe(false);
    if (!planned.ok) {
      expect(planned.problems.length).toBeGreaterThan(0);
      expect(planned.problems.every((problem) => problem.code.startsWith("E_"))).toBe(true);
    }
    const refusal = await captureRefusal(() => tool.execute(patch, ctx));
    expect(refusal.code).toMatch(/^E_/);
    expect(await readFile(join(cwd, "overlap.txt"), "utf-8")).toBe(original);
  });
});
