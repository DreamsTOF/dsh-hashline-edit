/**
 * Spec §10 acceptance at the dsh surface (bullet 9 + read-contract half of
 * bullet 5 in §9 step 5):
 *
 * - `apply_patch` is registered and `edit` is not: it is the only mutation
 *   entry point on the agent's tool table;
 * - the `read` tool's `HASH│content` output contract is unchanged;
 * - the dsh `apply_patch` adapter executes a patch over the real engine and
 *   maps a refusal to a typed `DshToolError`.
 *
 * `dsh/tools/apply-patch.ts` is owned by the surface lane (A4); the dynamic
 * import keeps this test type-checking against the frozen shared contract while
 * that file is still absent. The first test fails loudly until it lands.
 *
 * @module dsh-hashline-edit/dsh/tools/apply-patch.test
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import type { ToolDefinition } from "@deepseek-ai/dsh-tools";

import { apply } from "../index.js";
import type { ToolDependencies } from "../contracts.js";
import {
  anchorRows,
  makeExec,
  makeWorkspace,
  nodeFileIO,
  permissiveSandbox,
} from "../../test/apply-patch/acceptance-helpers.js";
import { buildReadTool } from "./read.js";
import { DshToolError } from "./errors.js";

import { HASH_LEN } from "../../src/hashline/alphabet.js";
/**
 * WHY a runtime specifier: `dsh/tools/apply-patch.ts` is delivered by the surface
 * lane (A4). A variable specifier keeps this file type-checking and knip-clean
 * while the module is absent; the first test below fails loudly until it lands.
 */
const surfaceSpecifier = "./apply-patch.js";
const surfaceModule = (await import(surfaceSpecifier).catch(() => undefined)) as
  | {
      readonly buildApplyPatchTool?: (deps: ToolDependencies) => ToolDefinition;
      readonly APPLY_PATCH_TOOL_NAME?: string;
    }
  | undefined;

const roots: string[] = [];

async function workspace(prefix: string): Promise<string> {
  const dir = await makeWorkspace(prefix);
  roots.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

function deps(): ToolDependencies {
  return { io: nodeFileIO, sandbox: permissiveSandbox };
}

/**
 * Install the plugin into a minimal fake Cordis agent and return the tool names
 * its agent-scoped table received, in registration order.
 */
function registeredToolNames(cwd: string): string[] {
  const names: string[] = [];
  const agentCreated: Array<(payload: { agent: unknown }) => void> = [];
  const agentCtx = {
    effect<T>(fn: () => T): () => void {
      const dispose = fn();
      return () => {
        if (typeof dispose === "function") (dispose as () => void)();
      };
    },
    tools: {
      register(definition: { name: string }): () => void {
        names.push(definition.name);
        return () => {};
      },
    },
    on(): () => void {
      return () => {};
    },
    get(): undefined {
      return undefined;
    },
  };
  const rootCtx = {
    get(): undefined {
      return undefined;
    },
    on(event: string, handler: (payload: { agent: unknown }) => void): () => void {
      if (event === "agent/created") agentCreated.push(handler);
      return () => {};
    },
    effect(execute: () => () => void): () => void {
      const dispose = execute();
      return () => dispose();
    },
    logger: { warn(): void {} },
  };
  // WHY the cast: the fake implements only the surface `apply` touches; the
  // production Context is a Cordis service container the test never builds.
  apply(rootCtx as never);
  const agent = { id: "surface-session", session: { header: { cwd } }, ctx: agentCtx };
  for (const listener of agentCreated) listener({ agent });
  return names;
}

describe("dsh surface — apply_patch registration", () => {
  it("delivers dsh/tools/apply-patch.ts with buildApplyPatchTool and APPLY_PATCH_TOOL_NAME", () => {
    expect(surfaceModule, "dsh/tools/apply-patch.ts is not delivered yet (A4)").toBeDefined();
    expect(typeof surfaceModule?.buildApplyPatchTool).toBe("function");
    expect(surfaceModule?.APPLY_PATCH_TOOL_NAME).toBe("apply_patch");
  });

  it("registers apply_patch and no edit by default on the agent tool table", () => {
    const cwd = process.cwd();
    const names = registeredToolNames(cwd);
    expect(names).toContain("apply_patch");
    expect(names).toContain("read");
    expect(names).not.toContain("edit"); // edit defaults off
  });

  it.skipIf(surfaceModule?.buildApplyPatchTool === undefined)(
    "executes a patch through the dsh adapter and returns the model envelope",
    async () => {
      const cwd = await workspace("ap4-dsh-apply-");
      const tool = surfaceModule!.buildApplyPatchTool!(deps());
      const { exec } = makeExec(cwd, "dsh-apply");
      const patch = ["*** Begin Patch", "*** Add File: hello.txt", "+hello", "*** End Patch"].join(
        "\n",
      );

      const result = (await tool.execute({ input: patch }, exec)) as {
        content: Array<{ type: string; text: string }>;
        details: { files: Array<{ status: string; path: string }> };
      };

      expect(await readFile(join(cwd, "hello.txt"), "utf-8")).toBe("hello\n");
      expect(result.content[0]?.text).toContain("A hello.txt");
      expect(result.details.files).toContainEqual(
        expect.objectContaining({ status: "A", path: "hello.txt" }),
      );
    },
  );
  it.skipIf(surfaceModule?.buildApplyPatchTool === undefined)(
    "maps a rejection to a typed DshToolError",
    async () => {
      const cwd = await workspace("ap4-dsh-refusal-");
      await writeFile(join(cwd, "config.txt"), "retries: 3\ntimeout: 30\nretries: 3\n", "utf-8");
      const tool = surfaceModule!.buildApplyPatchTool!(deps());
      const { exec } = makeExec(cwd, "dsh-refusal");
      const patch = [
        "*** Begin Patch",
        "*** Update File: config.txt",
        "@@",
        "-retries: 3",
        "+retries: 5",
        "*** End Patch",
      ].join("\n");

      let caught: unknown;
      try {
        await tool.execute({ input: patch }, exec);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(DshToolError);
      const failure = caught as DshToolError;
      expect(failure.code).toBe("E_UNIQUE_MATCH");
      expect(failure.message).toContain("[E_UNIQUE_MATCH]");
      // reject-and-serve survives the host boundary: the current rows ride either the
      // pre-rendered served block or the message itself.
      expect(failure.servedBlock || failure.message).toMatch(
        new RegExp(`[A-Za-z0-9]{${HASH_LEN}}│retries: 3`, "u"),
      );
    },
  );
});

describe("dsh surface — read output contract", () => {
  it("keeps the HASH│content row contract on the read tool", async () => {
    const cwd = await workspace("ap4-dsh-read-");
    await writeFile(join(cwd, "sample.txt"), "alpha\nbeta\n", "utf-8");
    const tool = buildReadTool(deps());
    const { exec } = makeExec(cwd, "dsh-read");

    const result = (await tool.execute({ path: "sample.txt" }, exec)) as { text: string };

    expect(anchorRows(result.text).map((row) => row.content)).toEqual(["alpha", "beta"]);
    expect(result.text).not.toContain("│sample.txt");
  });
});
