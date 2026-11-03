/**
 * Acceptance tests for the dsh `edit` tool (lanes M1–M2).
 *
 * These drive the dsh definition directly (the dsh registry is out of scope here): the tool must
 * apply an anchor-served edit, return the upstream diff/details envelope untouched, reject a stale
 * anchor with the registry's typed code, and let the next edit chain from the diff's fresh anchors
 * without a re-read.
 *
 * Served anchors come from the pi `read` tool over the same store and session the dsh wrapper
 * uses — the serving contract is host-independent, and re-implementing it in the test would test a
 * fixture rather than the seam.
 */
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
import { buildEditTool, EDIT_TOOL_NAME } from "./edit.js";
import { DshToolError } from "./errors.js";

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
  // The edit use case reaches node:fs through the upstream core, not through this seam; M1 keeps
  // the FileIO object for the read/write lanes.
  return { io: {} as ToolDependencies["io"], sandbox };
}

interface ExecOptions {
  /** The live working directory handed to the tool (`workingDirectory` service). */
  cwd: string;
  /** Where the session was created; differs from `cwd` only in the live-directory test. */
  headerCwd?: string;
  sessionId?: string;
}

function makeExec(options: ExecOptions): ToolRunContext {
  const sessionId = options.sessionId ?? TEST_SESSION_ID;
  const session = { header: { cwd: options.headerCwd ?? options.cwd } };
  const agent = {
    id: sessionId,
    session,
    ctx: {
      get: (name: string) => (name === "workingDirectory" ? { get: () => options.cwd } : undefined),
    },
  };
  return {
    callId: "call-edit",
    rootCallId: "call-edit",
    name: EDIT_TOOL_NAME,
    arguments: {},
    signal: new AbortController().signal,
    agent,
    token: Symbol("edit-test"),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext;
}

/**
 * Serve `file`'s rows to the test session, returning the bare anchors in file order.
 * @param cwd - the directory both the pi read tool and the dsh exec resolve against.
 * @param file - the file name to read and serve.
 */
async function serve(cwd: string, file: string): Promise<string[]> {
  const { ctx, readTool } = setupIntegrationTest(cwd);
  const result = await readTool.execute("read-1", { file }, undefined, undefined, ctx);
  return anchorRows(getText(result)).map(extractHash);
}

describe("dsh edit tool", () => {
  it("applies one edit and returns the upstream diff/details envelope untouched", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const anchors = await serve(cwd, "sample.ts");
      const tool = buildEditTool(toolDeps());

      const result = (await tool.execute(
        {
          file: "sample.ts",
          edits: [{ anchor_from: anchors[1], anchor_to: anchors[1], text: "BBB" }],
        },
        makeExec({ cwd }),
      )) as Envelope;

      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");
      expect(result.content[0]?.text).toContain("Successfully edited 1 file(s)");
      // details.diff is the upstream projection, unchanged by the host layer.
      expect(result.details.diff).toContain("BBB");
    });
  });

  it("rejects a stale anchor with the registry's typed E_STALE_ANCHOR/E_TARGET_LOST code", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd, path }) => {
      const anchors = await serve(cwd, "sample.ts");
      // An out-of-band write moves the served line identity; the served anchor is now stale.
      await writeFile(path, "alpha\nBETA\ngamma\n", "utf-8");
      const tool = buildEditTool(toolDeps());

      let caught: unknown;
      try {
        await tool.execute(
          {
            file: "sample.ts",
            edits: [{ anchor_from: anchors[1], anchor_to: anchors[1], text: "two" }],
          },
          makeExec({ cwd }),
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(DshToolError);
      const failure = caught as DshToolError;
      expect(["E_STALE_ANCHOR", "E_TARGET_LOST"]).toContain(failure.code);
      expect(failure.message).toContain(`[${failure.code}]`);
      // The refusal is the model's retry instruction and must not be rewritten by the wrapper.
      expect(failure.message).toMatch(/^\[MODEL\] \[E_/);
      expect(await readFile(path, "utf-8")).toBe("alpha\nBETA\ngamma\n");
    });
  });

  it("chains the next edit from the returned diff anchors without a re-read", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd, path }) => {
      const anchors = await serve(cwd, "sample.ts");
      const tool = buildEditTool(toolDeps());

      const first = (await tool.execute(
        {
          file: "sample.ts",
          edits: [{ anchor_from: anchors[1], anchor_to: anchors[1], text: "BETA" }],
        },
        makeExec({ cwd }),
      )) as Envelope;
      // A `+HASH│content` diff row is a served row: its anchor addresses the new line 2.
      const fresh = /^\+([A-Za-z0-9]{4})│BETA$/m.exec(first.details.diff)?.[1];
      expect(fresh, "the diff must expose the fresh anchor of the edited line").toBeDefined();

      const second = (await tool.execute(
        {
          file: "sample.ts",
          edits: [{ anchor_from: fresh!, anchor_to: fresh!, text: "BETA-CHAINED" }],
        },
        makeExec({ cwd }),
      )) as Envelope;

      // No read happened between the two edits; the diff anchors were the only source.
      expect(await readFile(path, "utf-8")).toBe("alpha\nBETA-CHAINED\ngamma\n");
      expect(second.content[0]?.text).toContain("Successfully edited");
      expect(second.details.diff).toContain("BETA-CHAINED");
    });
  });

  it("resolves relative paths against the live working directory, not the session header", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const anchors = await serve(cwd, "sample.ts");
      // The session was created elsewhere; only the workingDirectory service names the live dir.
      const headerCwd = await mkdtemp(join(cwd, "decoy-"));
      const tool = buildEditTool(toolDeps());

      await tool.execute(
        {
          file: "sample.ts",
          edits: [{ anchor_from: anchors[1], anchor_to: anchors[1], text: "BBB" }],
        },
        makeExec({ cwd, headerCwd }),
      );

      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");
    });
  });

  it("keeps dsh escalation fields out of the upstream wire payload", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const anchors = await serve(cwd, "sample.ts");
      // A confining install advertises the two escalation fields; the upstream wire does not know them.
      const confined: SandboxController = {
        escalationModes: ["workspace-write"],
        schemaFields: () => ({
          sandbox_permissions: { type: "string", enum: ["workspace-write"] },
          justification: { type: "string" },
        }),
        resolve: async () => ({
          kind: "confined",
          policy: { mode: "workspace-write", workspaceRoot: cwd },
        }),
        mapError: (error) => error,
      };
      const tool = buildEditTool({ io: {} as ToolDependencies["io"], sandbox: confined });

      const result = (await tool.execute(
        {
          file: "sample.ts",
          edits: [{ anchor_from: anchors[1], anchor_to: anchors[1], text: "BBB" }],
          sandbox_permissions: "workspace-write",
          justification: "the workspace file needs this edit",
        },
        makeExec({ cwd }),
      )) as Envelope;

      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");
      expect(result.content[0]?.text).toContain("Successfully edited");
    });
  });

  it("shows the item-level file slot to the model", () => {
    // WHY: the wire already accepted item `file` (t14, items are additionalProperties: true), but
    // WHY: the model reads THIS schema — an absent slot means it never learns one call may cross files.
    // WHY: `defineTool` converts the parameter spec to a full JSON schema, so the model-facing
    // WHY: shape nests the properties one level down under `properties`.
    const parameters = buildEditTool(toolDeps()).parameters as unknown as {
      properties: { edits: { items: { properties: Record<string, unknown> } } };
    };
    const slot = parameters.properties.edits.items.properties.file as {
      oneOf: Array<{ type: string; description?: string }>;
    };
    expect(slot.oneOf.map((entry) => entry.type)).toEqual(["string", "null"]);
    expect(slot.oneOf[0]?.description).toContain('omit it (or null) to edit the call\'s "file"');
    expect(slot.oneOf[0]?.description).toContain("one call crosses files");
  });
});

/** Run a tool call that must be refused, returning the typed host error. */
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

/** The core envelope slots a host must not drop while converting a refusal. */
interface RefusalShape {
  /** Options the core renders after the refusal text, in order. */
  readonly options?: readonly string[];
  /** Whether the refusal serves reject-and-serve rows. */
  readonly rows?: "none" | "some";
  /** Whether the refusal carries (and embeds) a pre-rendered serve block. */
  readonly block?: "none" | "served";
  /** The wire `details.cause` the core carried; several are honest for one scenario. */
  readonly diagnosis?: string | readonly string[];
}

/** Pin the core's model-facing refusal shape after the host conversion. */
function expectRefusalShape(failure: DshToolError, code: string, shape: RefusalShape): void {
  expect(failure.code).toBe(code);
  // The rendered `[MODEL] [E_*]` header must stay the first line the model reads.
  expect(failure.message.startsWith(`[MODEL] [${code}] `)).toBe(true);
  if (shape.options !== undefined) {
    // The trailing guidance list is part of the retry contract; a truncated list is a lost remedy.
    expect(failure.message).toContain(`Options: ${shape.options.join("; or ")}.`);
  }
  if (shape.rows === "some") expect(failure.servedRows.length).toBeGreaterThan(0);
  if (shape.rows === "none") expect(failure.servedRows).toHaveLength(0);
  if (shape.block === "served") {
    expect(failure.servedBlock).not.toBe("");
    // The rendered text embeds the pre-rendered block verbatim; a dropped block is a visible loss.
    expect(failure.message).toContain(failure.servedBlock);
  }
  if (shape.block === "none") expect(failure.servedBlock).toBe("");
  if (shape.diagnosis !== undefined) {
    const allowed = typeof shape.diagnosis === "string" ? [shape.diagnosis] : shape.diagnosis;
    expect(allowed).toContain(failure.diagnosis);
  }
}

describe("dsh edit refusal surface", () => {
  it("preserves [E_TARGET_LOST] with its diagnosis and no rows", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd, path }) => {
      const anchors = await serve(cwd, "sample.ts");
      await writeFile(path, "alpha\nBETA\ngamma\n", "utf-8");

      const failure = await refusalOf(() =>
        buildEditTool(toolDeps()).execute(
          {
            file: "sample.ts",
            edits: [{ anchor_from: anchors[1], anchor_to: anchors[1], text: "two" }],
          },
          makeExec({ cwd }),
        ),
      );

      expectRefusalShape(failure, "E_TARGET_LOST", {
        rows: "none",
        block: "none",
        diagnosis: "retirement",
      });
      expect(failure.message).toContain("no longer resolves");
    });
  });

  it("preserves [E_STALE_RANGE] with its fresh-read block", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\nddd\n", async ({ cwd, path }) => {
      const anchors = await serve(cwd, "sample.ts");
      // Same-length interior rewrite: the served window's identity no longer reconciles.
      await writeFile(path, "aaa\nBBB\nccc\nddd\n", "utf-8");

      const failure = await refusalOf(() =>
        buildEditTool(toolDeps()).execute(
          {
            file: "sample.ts",
            edits: [{ anchor_from: anchors[0], anchor_to: anchors[3], text: "x" }],
          },
          makeExec({ cwd }),
        ),
      );

      expectRefusalShape(failure, "E_STALE_RANGE", {
        rows: "some",
        block: "served",
        diagnosis: ["retirement", "served-range staleness"],
      });
      expect(failure.message).toContain("Current range (fresh read):");
    });
  });

  it("preserves [E_UNVERIFIED_RANGE] with its fresh-read block", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\nddd\n", async ({ cwd }) => {
      const anchors = await serve(cwd, "sample.ts");
      const tool = buildEditTool(toolDeps());
      // Retire the served line 1 identity while line 3's bound survives live and unshifted.
      await tool.execute(
        {
          file: "sample.ts",
          edits: [{ anchor_from: anchors[0], anchor_to: anchors[0], text: "AAA" }],
        },
        makeExec({ cwd }),
      );

      const failure = await refusalOf(() =>
        tool.execute(
          {
            file: "sample.ts",
            edits: [{ anchor_from: anchors[0], anchor_to: anchors[2], text: "x" }],
          },
          makeExec({ cwd }),
        ),
      );

      // The live base has E_UNVERIFIED_RANGE; the task's E_UNSERVED_RANGE is its retired name
      // (ADR-0020 / GLOSSARY): the interior-hole code is E_STALE_RANGE and the boundary one is this.
      expectRefusalShape(failure, "E_UNVERIFIED_RANGE", {
        rows: "some",
        block: "served",
        diagnosis: "retirement",
      });
      expect(failure.message).toContain("Current range (fresh read):");
    });
  });

  it("preserves [E_BATCH_ABORT] with its trailing Options list", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const anchors = await serve(cwd, "sample.ts");

      const failure = await refusalOf(() =>
        buildEditTool(toolDeps()).execute(
          {
            file: "sample.ts",
            edits: [
              { anchor_from: anchors[0], anchor_to: anchors[1], text: "X" },
              { anchor_from: anchors[1], anchor_to: anchors[2], text: "Y" },
            ],
          },
          makeExec({ cwd }),
        ),
      );

      expectRefusalShape(failure, "E_BATCH_ABORT", {
        rows: "none",
        block: "served",
        options: ["merge the overlapping items into one span", "split them across separate calls"],
      });
      expect(failure.message).toContain("Overlapping spans in sample.ts.");
    });
  });

  it("preserves [E_SUSPICIOUS_TEXT] with its trailing Options list", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const anchors = await serve(cwd, "sample.ts");

      const failure = await refusalOf(() =>
        buildEditTool(toolDeps()).execute(
          {
            file: "sample.ts",
            edits: [{ anchor_from: anchors[0], anchor_to: anchors[0], text: `${anchors[1]}│bbb` }],
          },
          makeExec({ cwd }),
        ),
      );

      expectRefusalShape(failure, "E_SUSPICIOUS_TEXT", {
        rows: "none",
        block: "none",
        options: [
          "omit the anchors from text and retry with the same anchors",
          'declare mode: "literal" to write the lines verbatim',
        ],
      });
      expect(failure.message).toContain("rejected: line");
    });
  });

  it("carries the raw E_BAD_PAYLOAD message and re-attributes it to edit", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\nddd\n", async ({ cwd }) => {
      const anchors = await serve(cwd, "sample.ts");

      const failure = await refusalOf(() =>
        buildEditTool(toolDeps()).execute(
          {
            file: "sample.ts",
            edits: [
              {
                anchor_from: anchors[0],
                anchor_to: anchors[2],
                text: "x",
                at: "before",
              },
            ],
          },
          makeExec({ cwd }),
        ),
      );

      expectRefusalShape(failure, "E_BAD_PAYLOAD", { rows: "none", block: "none" });
      // A routed payload refusal keeps the raw payload message on the envelope (not just the dump).
      expect(failure.payloadMessage).toContain(
        'Field "at" ("before") requires a single-line target span',
      );
      // And the host boundary re-attributes it to the call the model must repair.
      expect(failure.message).toContain("The edit payload is not valid:");
    });
  });
});
