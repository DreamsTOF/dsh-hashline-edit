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
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { SandboxController, ToolDependencies } from "../contracts.js";
import { loadP } from "../../src/prompts.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";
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

const ANCHOR = "A".repeat(HASH_LEN);
import { createLocalFileIO } from "../fs.js";
import { buildEditTool } from "../../test/support/dsh-edit-tool.js";
import { DshToolError } from "./errors.js";
import { buildReadTool } from "./read.js";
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

/** The read tool reads through a FileIO adapter, so its deps carry the local one. */
function readDeps(): ToolDependencies {
  return { io: createLocalFileIO(), sandbox };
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

/**
 * The presentation surface: what a host-local presenter sees for read/edit/undo. The assertions
 * drive the definitions' own `presentCall`/`presentResult`/`presentationMeta`, so the wiring
 * `defineTool` performs is covered rather than a copy of it.
 */
describe("dsh tool presentation", () => {
  /** Project one result's metadata through the definition's own projector, as the registry does. */
  function projectMeta(definition: ToolDefinition, args: unknown, value: unknown): unknown {
    const projector = definition.output.presentationMeta as
      | ((args: unknown, value: unknown) => unknown)
      | undefined;
    expect(typeof projector).toBe("function");
    return projector?.(args, value);
  }

  /** Present a completed outcome the way the harness does: content, failure flag, projected meta. */
  function presentResult(
    definition: ToolDefinition,
    args: unknown,
    content: Array<{ type: string; text: string }>,
    meta: unknown,
    isError = false,
  ): unknown {
    const present = definition.presentResult as
      | ((args: unknown, result: { content: unknown; isError: boolean; meta?: unknown }) => unknown)
      | undefined;
    expect(typeof present).toBe("function");
    return present?.(args, { content, isError, ...(meta === undefined ? {} : { meta }) });
  }

  it("declares a call presenter, a result presenter and a metadata projector on all three tools", () => {
    for (const definition of [
      buildReadTool(readDeps()),
      buildEditTool(toolDeps()),
      buildUndoTool(toolDeps()),
    ]) {
      expect(typeof definition.presentCall).toBe("function");
      expect(typeof definition.presentResult).toBe("function");
      expect(typeof definition.output.presentationMeta).toBe("function");
    }
  });

  it("renders an edit call as the diff of the literals it intends", () => {
    const definition = buildEditTool(toolDeps());
    const view = definition.presentCall?.({
      file: "a.ts",
      edits: [
        { anchor_from: "AAA", anchor_to: "BBB", text: "one" },
        { file: "b.ts", anchor_from: "CCC", anchor_to: "CCC", text: "two" },
        {
          anchor_from: "DDD",
          anchor_to: "DDD",
          text_ref: { anchor_from: "EEE", anchor_to: "EEE", mode: "copy" },
        },
      ],
    } as never);
    // WHY: `oldText: null` is the documented call-time spelling for "no prior content available",
    // WHY: and an item without literal text contributes no guessed hunk.
    expect(view).toEqual({
      card: "diff",
      title: "Edit a.ts",
      diffs: [
        { path: "a.ts", oldText: null, newText: "one" },
        { path: "b.ts", oldText: null, newText: "two" },
      ],
      locations: [{ path: "a.ts" }, { path: "b.ts" }],
    });
  });

  it("keeps the generic edit call card when no item carries literal text", () => {
    const definition = buildEditTool(toolDeps());
    expect(
      definition.presentCall?.({
        file: "a.ts",
        edits: [
          {
            anchor_from: "AAA",
            anchor_to: "AAA",
            text_ref: { anchor_from: "BBB", anchor_to: "BBB", file: "b.ts", mode: "cut" },
          },
        ],
      } as never),
    ).toEqual({
      card: "generic",
      title: "Edit a.ts",
      kind: "edit",
      locations: [{ path: "a.ts" }],
    });
  });

  it("projects an applied edit into hunks, a small metadata payload and the result card", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const anchors = await serve(cwd, "sample.ts");
      const definition = buildEditTool(toolDeps());
      const args = {
        file: "sample.ts",
        edits: [{ anchor_from: anchors[1], anchor_to: anchors[1], text: "BBB" }],
      };
      const value = (await definition.execute(args, makeExec(cwd, "edit"))) as unknown as Envelope;
      const meta = projectMeta(definition, args, value);
      // WHY: each side is the exact before/after text the annotated projection carried, so the card
      // WHY: shows the applied change rather than the whole file.
      // WHY: each side is the exact before/after text the annotated projection carried, so the card
      // WHY: shows the applied change rather than the whole file — and exactly ONE hunk, because a
      // WHY: collapsed context gap must not project as a second, empty one.
      const diffs = (
        meta as { diffs: Array<{ path: string; oldText: string | null; newText: string }> }
      ).diffs;
      expect(diffs).toHaveLength(1);
      expect(diffs[0]?.path).toBe("sample.ts");
      expect(diffs[0]?.oldText).toContain("bbb");
      expect(diffs[0]?.newText).toContain("BBB");
      // WHY: metadata rides the session log beside every result, so it stays far below the diff text
      // WHY: the model sees; this is the measured size for a one-line change.
      expect(JSON.stringify(meta).length).toBeLessThan(1_024);
      expect(presentResult(definition, args, value.content, meta)).toEqual({
        card: "diff",
        title: "Edit sample.ts",
        diffs,
      });
      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");
    });
  });

  it("renders a successful undo as the diff of the change it reverted", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      await editMiddleLine(cwd);
      const definition = buildUndoTool(toolDeps());
      const args = { path: "sample.ts" };
      const value = (await definition.execute(args, makeExec(cwd))) as unknown as Envelope;
      const meta = projectMeta(definition, args, value);
      const card = presentResult(definition, args, value.content, meta) as {
        card: string;
        title: string;
        diffs: Array<{ path: string; oldText: string | null; newText: string }>;
      };
      expect(card).toMatchObject({ card: "diff", title: "Undo sample.ts" });
      expect(card.diffs).toHaveLength(1);
      expect(card.diffs[0]?.oldText).toContain("BBB");
      expect(card.diffs[0]?.newText).toContain("bbb");
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("keeps the generic result card for a refusal or an unusable payload", () => {
    const definition = buildUndoTool(toolDeps());
    const args = { path: "sample.ts" };
    const refused = [{ type: "text", text: "no history" }];
    expect(presentResult(definition, args, refused, undefined, true)).toBeUndefined();
    expect(presentResult(definition, args, refused, { diffs: "nope" })).toBeUndefined();
    expect(presentResult(definition, args, refused, { diffs: [] })).toBeUndefined();
  });

  it("projects a served read into the file card, keeping the window's own line numbers", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\nddd\n", async ({ cwd }) => {
      const definition = buildReadTool(readDeps());
      const args = { path: "sample.ts", offset: 2, limit: 2 };
      const value = (await definition.execute(args, makeExec(cwd, "read"))) as unknown as {
        text: string;
        presentation: {
          path: string;
          offset: number;
          lines: Array<{ number: number; text: string }>;
          totalLines: number;
        };
      };
      expect(value.presentation).toEqual({
        path: "sample.ts",
        offset: 2,
        lines: [
          { number: 2, text: "bbb" },
          { number: 3, text: "ccc" },
        ],
        totalLines: 4,
      });
      const content = [{ type: "text", text: value.text }];
      expect(
        presentResult(definition, args, content, projectMeta(definition, args, value)),
      ).toEqual({
        card: "read",
        title: "Read sample.ts",
        path: "sample.ts",
        offset: 2,
        lines: [
          { number: 2, text: "bbb" },
          { number: 3, text: "ccc" },
        ],
        totalLines: 4,
        content,
      });
    });
  });

  it("serves a verbatim read's lines from its own page range", async () => {
    await withTempDir("dsh-read-verbatim-", async (dir) => {
      await writeFile(join(dir, "sample.txt"), "aaa\nbbb\nccc\nddd\n", "utf-8");
      const definition = buildReadTool(readDeps());
      const args = { path: "sample.txt", mode: "verbatim", offset: 2, limit: 2 };
      const value = (await definition.execute(args, makeExec(dir, "read"))) as unknown as {
        presentation: {
          offset: number;
          lines: Array<{ number: number; text: string }>;
          totalLines: number;
        };
      };
      expect(value.presentation).toEqual({
        path: "sample.txt",
        offset: 2,
        lines: [
          { number: 2, text: "bbb" },
          { number: 3, text: "ccc" },
        ],
        totalLines: 4,
      });
    });
  });

  it("caps the read card payload at the same order as the preset read's own metadata", async () => {
    await withTempDir("dsh-read-card-", async (dir) => {
      const text = `${Array.from({ length: 500 }, (_unused, index) => `line ${index + 1}`).join("\n")}\n`;
      await writeFile(join(dir, "big.txt"), text, "utf-8");
      const definition = buildReadTool(readDeps());
      const args = { path: "big.txt", offset: 1, limit: 500 };
      const value = (await definition.execute(args, makeExec(dir, "read"))) as unknown as {
        presentation: { lines: Array<{ number: number; text: string }>; totalLines: number };
      };
      // WHY: the card is bounded even when the file is not — the payload is persisted per result —
      // WHY: while `totalLines` stays the file's exact count so the card can still say "N of M".
      expect(value.presentation.lines.length).toBe(400);
      expect(value.presentation.totalLines).toBe(500);
      const meta = projectMeta(definition, args, value);
      const bytes = JSON.stringify(meta).length;
      // WHY: our payload is exactly the shape the preset's read projects for one window
      // WHY: (`{path, offset, lines, totalLines}`), so its size is the same order by construction:
      // WHY: measured here against that very shape over the same lines.
      expect(bytes).toBe(
        JSON.stringify({
          path: "big.txt",
          offset: 1,
          lines: value.presentation.lines,
          totalLines: 500,
        }).length,
      );
      expect(bytes).toBeLessThan(32 * 1_024);
    });
  });

  it("caps the edit hunk projection at 24 hunks and drops whole hunks over the byte budget", () => {
    type Hunks = { diffs: Array<{ path: string; oldText: string | null; newText: string }> };
    const definition = buildEditTool(toolDeps());
    const project = (diff: string): Hunks =>
      projectMeta(definition, { file: "a.ts" }, { content: [], details: { diff } }) as Hunks;
    const hunk = (index: number, pad: number): string =>
      `--- f${index}.ts ---\n ${ANCHOR}│ctx\n-${ANCHOR}│old${index}${"o".repeat(pad)}\n+${ANCHOR}│new${index}${"n".repeat(pad)}`;

    // WHY: the count cap binds first — 30 small hunks keep exactly the first 24, in file order.
    const many = project(Array.from({ length: 30 }, (_unused, index) => hunk(index, 0)).join("\n"));
    expect(many.diffs).toHaveLength(24);
    expect(many.diffs.map((diff) => diff.path)).toEqual(
      Array.from({ length: 24 }, (_unused, index) => `f${index}.ts`),
    );

    // WHY: a hunk that would cross the byte budget is DROPPED, never cut in half — a half hunk
    // WHY: would read as a different edit, so the model-facing text stays the authority.
    const heavy = project(
      Array.from({ length: 12 }, (_unused, index) => hunk(index, 1_000)).join("\n"),
    );
    expect(heavy.diffs.length).toBeGreaterThan(0);
    expect(heavy.diffs.length).toBeLessThan(12);
    expect(JSON.stringify(heavy.diffs).length).toBeLessThanOrEqual(8_192);
    for (const diff of heavy.diffs) {
      expect(diff.newText.endsWith("(truncated)")).toBe(false);
    }

    // WHY: one side larger than a hunk budget IS cut, with an explicit marker, so a reader never
    // WHY: mistakes the cut for the end of the change.
    const oversized = project(
      `--- big.ts ---\n ${ANCHOR}│ctx\n-${ANCHOR}│${"o".repeat(3_000)}\n+${ANCHOR}│${"n".repeat(3_000)}`,
    );
    const marker = "\n… (truncated)";
    expect(oversized.diffs).toHaveLength(1);
    expect(oversized.diffs[0]?.oldText?.endsWith(marker)).toBe(true);
    expect(oversized.diffs[0]?.oldText?.length).toBe(2_048 + marker.length);
    expect(oversized.diffs[0]?.newText.endsWith(marker)).toBe(true);
  });
});
