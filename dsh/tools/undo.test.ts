/**
 * Acceptance tests for the dsh `undo_last_edit` tool (lane M1).
 *
 * The behavior under test is the host-agnostic `executeUndoLastEdit` seam plus the dsh adapter's
 * error mapping: a successful undo restores the pre-edit bytes and returns the restore diff; a
 * stale or absent undo history refuses through a typed throw (dsh has no in-band `isError`).
 */
import { readFile, writeFile } from "node:fs/promises";
import { beforeAll, describe, expect, it } from "vitest";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { SandboxController, ToolDependencies } from "../contracts.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import {
  anchorRows,
  extractHash,
  getText,
  setupIntegrationTest,
  TEST_SESSION_ID,
  useTestHome,
  withTempFile,
} from "../../test/support/fixtures.js";
import { buildEditTool } from "./edit.js";
import { DshToolError } from "./errors.js";
import { buildUndoTool, UNDO_TOOL_NAME } from "./undo.js";

useTestHome();

beforeAll(async () => {
  await initHasher();
});

/** The upstream envelope shape both dsh tools return as their canonical value. */
interface Envelope {
  content: Array<{ type: string; text: string }>;
  details: { diff: string; [key: string]: unknown };
}

const sandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};

function toolDeps(): ToolDependencies {
  return { io: {} as ToolDependencies["io"], sandbox };
}

function makeExec(cwd: string, name = UNDO_TOOL_NAME): ToolRunContext {
  const session = { header: { cwd } };
  const agent = {
    id: TEST_SESSION_ID,
    session,
    ctx: { get: () => undefined },
  };
  return {
    callId: "call-undo",
    rootCallId: "call-undo",
    name,
    arguments: {},
    signal: new AbortController().signal,
    agent,
    token: Symbol("undo-test"),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext;
}

/** Serve `file`'s rows to the test session, returning the bare anchors in file order. */
async function serve(cwd: string, file: string): Promise<string[]> {
  const { ctx, readTool } = setupIntegrationTest(cwd);
  const result = await readTool.execute("read-1", { file }, undefined, undefined, ctx);
  return anchorRows(getText(result)).map(extractHash);
}

/**
 * Serve a file, replace its middle line through the dsh edit tool, and hand back the edit target.
 * Shared by the undo tests: every one of them starts from one committed edit.
 */
async function editMiddleLine(cwd: string): Promise<void> {
  const anchors = await serve(cwd, "sample.ts");
  await buildEditTool(toolDeps()).execute(
    {
      file: "sample.ts",
      edits: [{ anchor_from: anchors[1], anchor_to: anchors[1], text: "BBB" }],
    },
    makeExec(cwd, "edit"),
  );
}

describe("dsh undo_last_edit tool", () => {
  it("restores the pre-edit content and returns the restore diff", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      await editMiddleLine(cwd);
      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");

      const result = (await buildUndoTool(toolDeps()).execute(
        { path: "sample.ts" },
        makeExec(cwd),
      )) as Envelope;

      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
      expect(result.content[0]?.text).toContain("Undone last edit on sample.ts.");
      expect(result.details.diff).toContain("bbb");
    });
  });

  it("surfaces a stale file as a typed E_UNDO_STALE error", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      await editMiddleLine(cwd);
      // An out-of-band write after the edit makes the revert unsafe.
      await writeFile(path, "aaa\nCHANGED\nccc\n", "utf-8");

      let caught: unknown;
      try {
        await buildUndoTool(toolDeps()).execute({ path: "sample.ts" }, makeExec(cwd));
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(DshToolError);
      const failure = caught as DshToolError;
      expect(failure.code).toBe("E_UNDO_STALE");
      expect(failure.message).toMatch(/\[E_UNDO_STALE\]/);
      expect(failure.message).toContain("modified after edit");
      expect(await readFile(path, "utf-8")).toBe("aaa\nCHANGED\nccc\n");
    });
  });

  it("surfaces an absent undo history as a typed error", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      await serve(cwd, "sample.ts");

      let caught: unknown;
      try {
        await buildUndoTool(toolDeps()).execute({ path: "sample.ts" }, makeExec(cwd));
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(DshToolError);
      const failure = caught as DshToolError;
      expect(failure.code).toBe("E_UNDO_UNAVAILABLE");
      expect(failure.message).toMatch(/no undo history/i);
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });
});
