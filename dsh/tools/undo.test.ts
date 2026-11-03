/**
 * Acceptance tests for the dsh `undo_last_edit` tool (lanes M1–M2).
 *
 * The behavior under test is the host-agnostic `executeUndoLastEdit` seam plus the dsh adapter's
 * error mapping: a successful undo restores the pre-edit bytes and returns the restore diff; a
 * stale or absent undo history refuses through a typed throw (dsh has no in-band `isError`).
 */
import { chmodSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { SandboxController, ToolDependencies } from "../contracts.js";
import { loadP } from "../../src/prompts.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import {
  anchorRows,
  extractHash,
  getText,
  setupIntegrationTest,
  TEST_SESSION_ID,
  useTestHome,
  withTempDir,
  withTempFile,
} from "../../test/support/fixtures.js";
import { buildEditTool } from "./edit.js";
import { DshToolError } from "./errors.js";
import { buildUndoTool, UNDO_DESCRIPTION, UNDO_TOOL_NAME } from "./undo.js";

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

const SOURCE_BEFORE = "a\nb\nc\nd\n";
const TARGET_BEFORE = "1\n2\n3\n";

/**
 * Commit one correlated foreign cut through the dsh edit tool: lines 2-3 of source.txt move into
 * line 1 of target.txt as one two-file transaction (ADR-0028).
 */
async function cutCorrelated(cwd: string): Promise<void> {
  await writeFile(join(cwd, "source.txt"), SOURCE_BEFORE, "utf-8");
  await writeFile(join(cwd, "target.txt"), TARGET_BEFORE, "utf-8");
  const target = await serve(cwd, "target.txt");
  const source = await serve(cwd, "source.txt");
  await buildEditTool(toolDeps()).execute(
    {
      file: "target.txt",
      edits: [
        {
          anchor_from: target[0],
          anchor_to: target[0],
          text_ref: {
            anchor_from: source[1],
            anchor_to: source[2],
            file: "source.txt",
            mode: "cut",
          },
        },
      ],
    },
    makeExec(cwd, "edit"),
  );
  // Pin the fixture: both members committed their side of the transaction.
  expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\nc\n2\n3\n");
  expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe("a\nd\n");
}

/** Run an undo that must be refused, returning the typed host error. */
async function refusalOf(run: () => Promise<unknown>): Promise<DshToolError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DshToolError);
  return caught as DshToolError;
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

describe("dsh undo_last_edit correlated and error parity", () => {
  it("reverts BOTH members of a correlated cut when the target is undone", async () => {
    await withTempDir("dsh-cut-undo-target-", async (cwd) => {
      await cutCorrelated(cwd);

      const result = (await buildUndoTool(toolDeps()).execute(
        { path: "target.txt" },
        makeExec(cwd),
      )) as Envelope;

      expect(result.content[0]?.text).toContain("Undone last edit");
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe(TARGET_BEFORE);
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe(SOURCE_BEFORE);
    });
  });

  it("reverts BOTH members of a correlated cut when the source is undone", async () => {
    await withTempDir("dsh-cut-undo-source-", async (cwd) => {
      await cutCorrelated(cwd);

      const result = (await buildUndoTool(toolDeps()).execute(
        { path: "source.txt" },
        makeExec(cwd),
      )) as Envelope;

      expect(result.content[0]?.text).toContain("Undone last edit");
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe(SOURCE_BEFORE);
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe(TARGET_BEFORE);
    });
  });

  it("refuses a stale correlated member as a typed E_UNDO_STALE and reverts neither", async () => {
    await withTempDir("dsh-cut-undo-stale-", async (cwd) => {
      await cutCorrelated(cwd);
      await writeFile(join(cwd, "source.txt"), "a\nd\nINJECTED\n", "utf-8");

      const failure = await refusalOf(() =>
        buildUndoTool(toolDeps()).execute({ path: "target.txt" }, makeExec(cwd)),
      );

      expect(failure.code).toBe("E_UNDO_STALE");
      expect(failure.message.startsWith("[MODEL] [E_UNDO_STALE] ")).toBe(true);
      // The refusal names the member that broke freshness, not the requested path.
      expect(failure.message).toContain("source.txt");
      // Fail closed: the requested member is not reverted either.
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\nc\n2\n3\n");
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe("a\nd\nINJECTED\n");
    });
  });

  // WHY win32-only: the induced write failure is a read-only target file, which NTFS enforces for
  // WHY: both rename and the write fallback; POSIX rename-over-file does not consult the file bits.
  it.skipIf(process.platform !== "win32")(
    "maps a defeated correlated revert to E_UNDO_REVERT_FAILED",
    async () => {
      await withTempDir("dsh-cut-undo-defeat-", async (cwd) => {
        await cutCorrelated(cwd);
        chmodSync(join(cwd, "source.txt"), 0o444);
        try {
          const failure = await refusalOf(() =>
            buildUndoTool(toolDeps()).execute({ path: "target.txt" }, makeExec(cwd)),
          );

          expect(failure.code).toBe("E_UNDO_REVERT_FAILED");
          expect(failure.message.startsWith("[MODEL] [E_UNDO_REVERT_FAILED] ")).toBe(true);
          // The registry message names the member and the durable repair that owns the residue.
          expect(failure.message).toContain("source.txt");
          expect(failure.message).toContain("repair");
          // The residue is real: the writable member landed, the read-only one could not.
          expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe(TARGET_BEFORE);
          expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe("a\nd\n");
        } finally {
          chmodSync(join(cwd, "source.txt"), 0o666);
          chmodSync(join(cwd, "target.txt"), 0o666);
        }
      });
    },
  );
});

describe("undo tool description", () => {
  it("stays byte-equal to the upstream prompt the guidance section loads", () => {
    // WHY: the tool description is inlined while dsh/guidance.ts loads prompts/undo-last-edit.md, so
    // WHY: an upstream prompt edit must fail here instead of drifting the two model-facing texts.
    expect(UNDO_DESCRIPTION).toBe(loadP("../prompts/undo-last-edit.md").trim());
  });
});
