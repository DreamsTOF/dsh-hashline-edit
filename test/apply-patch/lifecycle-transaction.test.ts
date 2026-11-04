import { describe, expect, it, beforeAll } from "vitest";
import { readFile, writeFile, rm, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { initHasher, lineHashes } from "../../src/hashline/hash-identity.js";
import { detectEnding, stripBOM, toLF } from "../../src/edit-diff.js";
import { commitPlan } from "../../src/apply-patch/commit.js";
import { createApplyPatchTool } from "../../src/apply-patch/tool.js";
import type {
  FileBaseline,
  PatchPlan,
  PlannedFile,
  PlannedMutation,
} from "../../src/apply-patch/types.js";
import { executeUndoLastEdit } from "../../src/edit-undo.js";
import { readEnvelope } from "../../src/error-envelope.js";
import {
  withTempDir,
  useTestHome,
  TEST_SESSION_ID,
  testSessionManager,
} from "../support/fixtures.js";

useTestHome();

beforeAll(async () => {
  await initHasher();
});

async function baselineFor(cwd: string, path: string): Promise<FileBaseline> {
  const absolutePath = join(cwd, path);
  const raw = (await readFile(absolutePath)).toString("utf-8");
  const { bom, text } = stripBOM(raw);
  const ending = detectEnding(text);
  const normalized = toLF(text);
  return {
    path,
    absolutePath,
    text: normalized,
    hashes: await lineHashes(normalized, absolutePath),
    bom,
    ending,
    exists: true,
  };
}

function emptyBaseline(cwd: string, path: string): FileBaseline {
  return {
    path,
    absolutePath: join(cwd, path),
    text: "",
    hashes: [],
    bom: "",
    ending: "\n",
    exists: false,
  };
}

function mutation(
  shape: "replace" | "insert" | "delete",
  startLine: number,
  endLine: number,
  lines: string[],
  patchLine = 1,
): PlannedMutation {
  return { kind: shape, range: { startLine, endLine }, lines, patchLine };
}

function planned(
  baseline: FileBaseline,
  lifecycle: PlannedFile["lifecycle"],
  mutations: PlannedMutation[],
): PlannedFile {
  return {
    path: baseline.path,
    absolutePath: baseline.absolutePath,
    lifecycle,
    baseline,
    mutations,
    references: [],
    writes: true,
  };
}

function planOf(files: PlannedFile[]): PatchPlan {
  return {
    files,
    referenceFiles: [],
    stats: {
      filesChanged: files.length,
      addedLines: files.reduce(
        (total, file) => total + file.mutations.reduce((n, m) => n + m.lines.length, 0),
        0,
      ),
      removedLines: files.reduce(
        (total, file) =>
          total +
          file.mutations.reduce(
            (n, m) =>
              n +
              (m.range.startLine <= m.range.endLine ? m.range.endLine - m.range.startLine + 1 : 0),
            0,
          ),
        0,
      ),
    },
  };
}

async function commitOrThrow(plan: PatchPlan, cwd: string, extra: Record<string, unknown> = {}) {
  const result = await commitPlan(plan, { cwd, sessionKey: TEST_SESSION_ID, ...extra });
  if (!result.ok) throw new Error(result.failure.message);
  return result;
}

async function undoAll(cwd: string, path: string) {
  const result = await executeUndoLastEdit({ path }, { cwd, sessionManager: testSessionManager });
  if (result.isError) throw new Error(result.content.map((c) => c.text).join("\n"));
  return result;
}

async function expectMissing(path: string): Promise<void> {
  await expect(readFile(path)).rejects.toThrow(/ENOENT|EISDIR/);
}

describe("apply_patch lifecycle transaction (A3)", () => {
  it("commits add/delete/move/text as one batch and one undo reverts every member", async () => {
    await withTempDir("ap4-lifecycle-batch-", async (cwd) => {
      await writeFile(join(cwd, "edit.txt"), "one\ntwo\nthree\n", "utf-8");
      await writeFile(join(cwd, "delete.txt"), "bye\nbye2\n", "utf-8");
      await writeFile(join(cwd, "move.txt"), "m1\nm2\n", "utf-8");

      const edit = await baselineFor(cwd, "edit.txt");
      const doomed = await baselineFor(cwd, "delete.txt");
      const moving = await baselineFor(cwd, "move.txt");
      const created = emptyBaseline(cwd, "nested/new.txt");

      const plan = planOf([
        planned(edit, { kind: "keep" }, [mutation("replace", 2, 2, ["TWO"], 4)]),
        planned(created, { kind: "add" }, [mutation("insert", 1, 0, ["hello", "world"], 6)]),
        planned(doomed, { kind: "delete" }, []),
        planned(
          moving,
          { kind: "move", to: "renamed.txt", toAbsolutePath: join(cwd, "renamed.txt") },
          [mutation("replace", 2, 2, ["M2"], 12)],
        ),
      ]);

      const committed = await commitOrThrow(plan, cwd);
      expect(committed.files.map((file) => file.status).sort()).toEqual(["A", "D", "M", "R"]);
      expect(await readFile(join(cwd, "edit.txt"), "utf-8")).toBe("one\nTWO\nthree\n");
      expect(await readFile(join(cwd, "nested/new.txt"), "utf-8")).toBe("hello\nworld\n");
      await expectMissing(join(cwd, "delete.txt"));
      expect(await readFile(join(cwd, "renamed.txt"), "utf-8")).toBe("m1\nM2\n");
      await expectMissing(join(cwd, "move.txt"));

      const undone = await undoAll(cwd, "edit.txt");
      expect(undone.content[0]?.text).toContain("Undone last edit on");
      expect(await readFile(join(cwd, "edit.txt"), "utf-8")).toBe("one\ntwo\nthree\n");
      await expectMissing(join(cwd, "nested/new.txt"));
      await expectMissing(join(cwd, "nested"));
      expect(await readFile(join(cwd, "delete.txt"), "utf-8")).toBe("bye\nbye2\n");
      expect(await readFile(join(cwd, "move.txt"), "utf-8")).toBe("m1\nm2\n");
      await expectMissing(join(cwd, "renamed.txt"));
    });
  });

  it("a throw between member writes rolls every written member back byte-identically", async () => {
    await withTempDir("ap4-lifecycle-abort-", async (cwd) => {
      await writeFile(join(cwd, "edit.txt"), "one\ntwo\n", "utf-8");
      await writeFile(join(cwd, "move.txt"), "m1\nm2\n", "utf-8");
      await writeFile(join(cwd, "delete.txt"), "bye\n", "utf-8");
      const preEdit = await readFile(join(cwd, "edit.txt"));
      const preMove = await readFile(join(cwd, "move.txt"));
      const preDelete = await readFile(join(cwd, "delete.txt"));

      const edit = await baselineFor(cwd, "edit.txt");
      const moving = await baselineFor(cwd, "move.txt");
      const doomed = await baselineFor(cwd, "delete.txt");
      const created = emptyBaseline(cwd, "new/dir/added.txt");
      const plan = planOf([
        planned(edit, { kind: "keep" }, [mutation("replace", 1, 1, ["ONE"])]),
        planned(created, { kind: "add" }, [mutation("insert", 1, 0, ["new"])]),
        planned(
          moving,
          { kind: "move", to: "moved.txt", toAbsolutePath: join(cwd, "moved.txt") },
          [],
        ),
        planned(doomed, { kind: "delete" }, []),
      ]);

      let calls = 0;
      const result = await commitPlan(plan, {
        cwd,
        sessionKey: TEST_SESSION_ID,
        onBetweenWrites: () => {
          calls += 1;
          if (calls === 3) throw new Error("injected failure after move");
        },
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.changedNothing).toBe(true);
      expect(result.failure.recovery?.restored.length).toBeGreaterThanOrEqual(3);
      expect(result.failure.recovery?.remaining).toEqual([]);

      expect(await readFile(join(cwd, "edit.txt"))).toEqual(preEdit);
      expect(await readFile(join(cwd, "move.txt"))).toEqual(preMove);
      expect(await readFile(join(cwd, "delete.txt"))).toEqual(preDelete);
      await expectMissing(join(cwd, "new/dir/added.txt"));
      await expectMissing(join(cwd, "new/dir"));
      await expectMissing(join(cwd, "moved.txt"));
    });
  });

  it("a failed move leaves no half state: source intact, destination untouched", async () => {
    await withTempDir("ap4-lifecycle-movefail-", async (cwd) => {
      await writeFile(join(cwd, "edit.txt"), "one\n", "utf-8");
      await writeFile(join(cwd, "move.txt"), "m1\n", "utf-8");
      const preMove = await readFile(join(cwd, "move.txt"));
      const edit = await baselineFor(cwd, "edit.txt");
      const moving = await baselineFor(cwd, "move.txt");
      const plan = planOf([
        planned(edit, { kind: "keep" }, [mutation("replace", 1, 1, ["ONE"])]),
        planned(
          moving,
          { kind: "move", to: "taken.txt", toAbsolutePath: join(cwd, "taken.txt") },
          [],
        ),
      ]);
      const result = await commitPlan(plan, {
        cwd,
        sessionKey: TEST_SESSION_ID,
        onBetweenWrites: async () => {
          // The destination appears inside the transaction window: the move must surface EEXIST,
          // and the rollback must restore the already-written edit member.
          await writeFile(join(cwd, "taken.txt"), "outside\n", "utf-8");
        },
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(await readFile(join(cwd, "move.txt"))).toEqual(preMove);
      expect(await readFile(join(cwd, "taken.txt"), "utf-8")).toBe("outside\n");
      expect(await readFile(join(cwd, "edit.txt"), "utf-8")).toBe("one\n");
    });
  });

  it("a preflight failure on one member leaves every file byte-identical", async () => {
    await withTempDir("ap4-lifecycle-preflight-", async (cwd) => {
      await writeFile(join(cwd, "edit.txt"), "one\ntwo\n", "utf-8");
      await writeFile(join(cwd, "victim.txt"), "gone\n", "utf-8");
      const preEdit = await readFile(join(cwd, "edit.txt"));
      const edit = await baselineFor(cwd, "edit.txt");
      const victim = await baselineFor(cwd, "victim.txt");
      await rm(join(cwd, "victim.txt"));
      const plan = planOf([
        planned(edit, { kind: "keep" }, [mutation("replace", 1, 1, ["ONE"])]),
        planned(victim, { kind: "delete" }, []),
      ]);
      const result = await commitPlan(plan, { cwd, sessionKey: TEST_SESSION_ID });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.changedNothing).toBe(true);
      expect(await readFile(join(cwd, "edit.txt"))).toEqual(preEdit);
    });
  });
  it("add creates missing directories and undo removes only what it created", async () => {
    await withTempDir("ap4-lifecycle-dirs-", async (cwd) => {
      await mkdir(join(cwd, "stable"), { recursive: true });
      const created = emptyBaseline(cwd, "stable/deep/a.txt");
      const plan = planOf([planned(created, { kind: "add" }, [mutation("insert", 1, 0, ["x"])])]);
      await commitOrThrow(plan, cwd);
      expect(await readFile(join(cwd, "stable/deep/a.txt"), "utf-8")).toBe("x\n");
      expect((await stat(join(cwd, "stable/deep"))).isDirectory()).toBe(true);
      await undoAll(cwd, "stable/deep/a.txt");
      await expectMissing(join(cwd, "stable/deep/a.txt"));
      await expectMissing(join(cwd, "stable/deep"));
      // The pre-existing parent survives.
      expect((await stat(join(cwd, "stable"))).isDirectory()).toBe(true);
    });
  });

  it("tool.ts orchestrates parse -> plan -> commit -> render and throws the rejection envelope", async () => {
    await withTempDir("ap4-tool-orchestration-", async (cwd) => {
      const created = emptyBaseline(cwd, "made.txt");
      const realPlan = planOf([
        planned(created, { kind: "add" }, [mutation("insert", 1, 0, ["made"])]),
      ]);
      const successEnvelope = {
        content: [{ type: "text" as const, text: "ok" }],
        details: {
          summary: "ok",
          diff: "",
          files: [],
          servedByPath: [],
          warnings: [],
          metrics: { files: 1, hunks: 1, addedLines: 1, removedLines: 0 },
        },
      };
      const tool = createApplyPatchTool({
        parse: () => ({ ok: true, document: { files: [], lineCount: 1 } }),
        plan: async () => ({ ok: true, plan: realPlan }),
        renderSuccess: () => successEnvelope,
        renderFailure: () => successEnvelope,
      });
      const result = await tool.execute("patch", { cwd, sessionKey: TEST_SESSION_ID });
      expect(result.content[0]?.text).toBe("ok");
      expect(await readFile(join(cwd, "made.txt"), "utf-8")).toBe("made\n");

      // Rejection: the plan seam supplies served[]; the tool must throw an envelope (no isError result).
      const rejecting = createApplyPatchTool({
        parse: () => ({ ok: true, document: { files: [], lineCount: 1 } }),
        plan: async () => ({
          ok: false,
          problems: [{ code: "E_PATCH_SYNTAX", patchLine: 3, message: "bad line" }],
          served: [
            {
              path: "probe.ts",
              rows: [{ position: 0, hash: "aB3x" }],
              text: "aB3x│alpha",
            },
          ],
        }),
        renderFailure: () => ({
          content: [{ type: "text" as const, text: "[MODEL] [E_PATCH_SYNTAX] bad line" }],
          details: successEnvelope.details,
        }),
      });
      let thrown: unknown;
      try {
        await rejecting.execute("patch", { cwd, sessionKey: TEST_SESSION_ID });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      const envelope = readEnvelope(thrown as Error);
      expect(envelope?.code).toBe("E_PATCH_SYNTAX");
      expect(envelope?.servedRows?.length).toBe(1);
      expect(envelope?.servedBlock).toContain("aB3x");
    });
  });
});
