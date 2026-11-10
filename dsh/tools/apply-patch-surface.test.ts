/**
 * A4 surface acceptance: the apply_patch tool definition, the fake-agent tool
 * table, and the native editor hide layer on DSH 0.2.2-alpha.3.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DomainError } from "../../src/domain-errors.js";
import type { ApplyPatchTool } from "../../src/apply-patch/tool.js";
import type { ApplyPatchToolResult } from "../../src/apply-patch/types.js";
import type { SandboxController, ToolDependencies } from "../contracts.js";
import { registerNativeToolHiding, stripSdkMembers } from "../hide.js";
import { installAgentTools } from "../index.js";
import { renderSectionDefault } from "../guidance.js";
import { DshToolError } from "./errors.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";
import { buildApplyPatchTool, previewPatch, writtenPatchPaths } from "./apply-patch.js";

const ANCHOR = "A".repeat(HASH_LEN);

const OK_RESULT: ApplyPatchToolResult = {
  content: [{ type: "text", text: "Updated 1 file:\nM sample.ts" }],
  details: {
    summary: "Updated 1 file:\nM sample.ts",
    diff: "",
    files: [{ status: "M", path: "sample.ts", addedLines: 1, removedLines: 1 }],
    servedByPath: [],
    warnings: [],
    metrics: { files: 1, hunks: 1, addedLines: 1, removedLines: 1 },
  },
};

const sandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};

function dependencies(overrides: Partial<ToolDependencies> = {}): ToolDependencies {
  return {
    io: {
      read: async () => new Uint8Array(),
      write: async () => {},
      stat: async () => undefined,
      readdir: async () => [],
    },
    sandbox,
    ...overrides,
  };
}

function makeExec(cwd: string): ToolRunContext {
  const agent = {
    id: "apply-patch-test-session",
    session: { header: { cwd } },
    ctx: { get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined) },
  };
  return {
    callId: "call-apply-patch",
    rootCallId: "call-apply-patch",
    name: "apply_patch",
    arguments: {},
    signal: new AbortController().signal,
    agent,
    token: Symbol("apply-patch-test"),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext;
}

function fakeUseCase(): ApplyPatchTool & { inputs: string[] } {
  const inputs: string[] = [];
  return {
    inputs,
    async execute(input: string): Promise<ApplyPatchToolResult> {
      inputs.push(input);
      return OK_RESULT;
    },
    async plan() {
      return { ok: false, problems: [], served: [] };
    },
  };
}

interface RegisteredSection {
  readonly name: string;
  readonly order: number;
  text: string | ((context: unknown) => string);
}

interface Harness {
  readonly root: Context;
  readonly agent: Agent;
  readonly warnings: string[];
  readonly restrictCalls: Array<{ deny?: readonly string[] }>;
  readonly guards: Array<(execution: { name: string }) => string | undefined>;
  readonly sections: Map<string, RegisteredSection>;
  visibleToolNames(): string[];
  listenerNames(): string[];
  setSection(name: string, text: string): void;
  assemble(): Promise<{
    sections: Array<{ name?: string; text?: string }>;
    contexts: unknown[];
    variables: Record<string, never>;
  }>;
  dispose(): void;
}

function fakeDefinition(name: string): ToolDefinition {
  return {
    name,
    description: name,
    parameters: { type: "object", properties: {} },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: () => [],
    },
    execute: async () => ({}),
  } as unknown as ToolDefinition;
}

function createHarness(options: { failApplyPatch?: boolean } = {}): Harness {
  const globalTools = new Map<string, ToolDefinition>([
    ["apply_patch", fakeDefinition("apply_patch")],
    ["edit", fakeDefinition("edit")],
    ["str_replace_editor", fakeDefinition("str_replace_editor")],
    ["write", fakeDefinition("write")],
  ]);
  const scoped = new Map<string, ToolDefinition>();
  const restrictions: Array<{ deny?: readonly string[] }> = [];
  const guards: Array<(execution: { name: string }) => string | undefined> = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const sections = new Map<string, RegisteredSection>();
  const cleanups: Array<() => void> = [];
  const warnings: string[] = [];

  const ctx = {
    tools: {
      register(definition: ToolDefinition): () => void {
        if (options.failApplyPatch === true && definition.name === "apply_patch") {
          throw new Error("duplicate tool apply_patch");
        }
        if (scoped.has(definition.name)) throw new Error("duplicate tool " + definition.name);
        scoped.set(definition.name, definition);
        return () => {
          scoped.delete(definition.name);
        };
      },
      restrict(filter: { deny?: readonly string[] }): () => void {
        restrictions.push(filter);
        return () => {
          const index = restrictions.indexOf(filter);
          if (index >= 0) restrictions.splice(index, 1);
        };
      },
      guard(guard: (execution: { name: string }) => string | undefined): () => void {
        guards.push(guard);
        return () => {
          const index = guards.indexOf(guard);
          if (index >= 0) guards.splice(index, 1);
        };
      },
      get(name: string): ToolDefinition | undefined {
        const denied = restrictions.some((filter) => filter.deny?.includes(name) === true);
        return scoped.get(name) ?? (denied ? undefined : globalTools.get(name));
      },
    },
    systemPrompt: {
      section(section: RegisteredSection): () => void {
        sections.set(section.name, section);
        return () => {
          sections.delete(section.name);
        };
      },
      getSectionOrder: (): number => 1100,
    },
    effect(execute: () => () => void): () => Promise<void> {
      cleanups.push(execute());
      return async () => {};
    },
    on(event: string, handler: (...args: unknown[]) => unknown): () => void {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
      return () => {
        const current = listeners.get(event) ?? [];
        listeners.set(
          event,
          current.filter((candidate) => candidate !== handler),
        );
      };
    },
    get(): undefined {
      return undefined;
    },
  };

  const agent = { id: "apply-patch-test-agent", ctx } as unknown as Agent;
  const root = {
    on(): () => void {
      return () => {};
    },
    get(): undefined {
      return undefined;
    },
    logger: {
      warn(message: string): void {
        warnings.push(message);
      },
    },
    tools: {
      get(name: string): ToolDefinition | undefined {
        return globalTools.get(name);
      },
    },
  } as unknown as Context;

  return {
    root,
    agent,
    warnings,
    restrictCalls: restrictions,
    guards,
    sections,
    visibleToolNames(): string[] {
      const denied = new Set(restrictions.flatMap((filter) => filter.deny ?? []));
      return [...[...globalTools.keys()].filter((name) => !denied.has(name)), ...scoped.keys()];
    },
    listenerNames(): string[] {
      return [...listeners.keys()];
    },
    setSection(name: string, text: string): void {
      sections.set(name, { name, order: 0, text });
    },
    async assemble() {
      const base = (): {
        sections: Array<{ name?: string; text?: string }>;
        contexts: unknown[];
        variables: Record<string, never>;
      } => ({
        sections: [...sections.values()].map((section) => ({
          name: section.name,
          text: typeof section.text === "function" ? section.text({}) : section.text,
        })),
        contexts: [],
        variables: {},
      });
      const handlers = listeners.get("system-prompt/assemble") ?? [];
      const invoke = async (index: number): Promise<ReturnType<typeof base>> =>
        index >= handlers.length
          ? base()
          : (handlers[index]!(base(), {}, () => invoke(index + 1)) as Promise<
              ReturnType<typeof base>
            >);
      return invoke(0);
    },
    dispose(): void {
      while (cleanups.length > 0) cleanups.pop()?.();
    },
  };
}

let dshHome: string | undefined;

beforeEach(async () => {
  dshHome = await mkdtemp(join(tmpdir(), "dsh-apply-patch-home-"));
  process.env.DSH_HOME = dshHome;
});

afterEach(async () => {
  delete process.env.DSH_HOME;
  if (dshHome !== undefined) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        await rm(dshHome, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }
  dshHome = undefined;
});

describe("apply_patch tool definition", () => {
  it("declares one string input and no other product field", () => {
    const definition = buildApplyPatchTool(dependencies());
    expect(definition.name).toBe("apply_patch");
    expect(definition.description).toContain("every hunk MUST be an identity hunk");
    const parameters = definition.parameters as {
      properties: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(parameters.properties)).toEqual(["input"]);
    expect((parameters.properties.input as { description?: string }).description).toContain(
      "*** Begin Patch",
    );
    expect((parameters.properties.input as { type?: string }).type).toBe("string");
    expect(parameters.required).toContain("input");
  });

  it("adds the sandbox escalation fields only when the host advertises them", () => {
    const confined: SandboxController = {
      ...sandbox,
      escalationModes: ["workspace-write"],
    };
    const parameters = buildApplyPatchTool(dependencies({ sandbox: confined })).parameters as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(parameters.properties)).toEqual([
      "input",
      "sandbox_permissions",
      "justification",
    ]);
  });

  it("delegates the raw patch text to the use case", async () => {
    const useCase = fakeUseCase();
    const tool = buildApplyPatchTool(dependencies(), { create: () => useCase });
    const input = "*** Begin Patch\n*** Add File: sample.ts\n+x\n*** End Patch";
    const result = await tool.execute({ input }, makeExec("C:\\work"));
    expect(useCase.inputs).toEqual([input]);
    expect(result).toEqual(OK_RESULT);
  });

  it("maps a thrown use-case refusal to DshToolError with its served rows", async () => {
    const refused: ApplyPatchTool = {
      async execute() {
        throw new DomainError("E_STALE_ANCHOR", {
          headline: "anchor wUpX was superseded in sample.ts",
          cause: "anchor staleness",
          servedRows: [{ position: 1, hash: "wUpX" }],
          servedBlock: "wUpX│current line",
        });
      },
      async plan() {
        return { ok: false, problems: [], served: [] };
      },
    };
    const tool = buildApplyPatchTool(dependencies(), { create: () => refused });
    await expect(
      tool.execute({ input: "*** Begin Patch\n*** End Patch" }, makeExec("C:\\work")),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(DshToolError);
      expect((error as DshToolError).code).toBe("E_STALE_ANCHOR");
      expect((error as DshToolError).servedRows).toEqual([{ position: 1, hash: "wUpX" }]);
      expect((error as DshToolError).servedBlock).toBe("wUpX│current line");
      return true;
    });
  });

  it("renders an add-file patch as the pending diff card and a completed diff card", () => {
    const tool = buildApplyPatchTool(dependencies());
    const args = {
      input: "*** Begin Patch\n*** Add File: src/new.ts\n+hello\n+world\n*** End Patch",
    };

    expect(tool.presentCall?.(args)).toEqual({
      card: "diff",
      title: "Apply patch",
      diffs: [{ path: "src/new.ts", oldText: null, newText: "hello\nworld" }],
      locations: [{ path: "src/new.ts" }],
    });
    expect(
      tool.presentResult?.(args, {
        content: [{ type: "text", text: "Updated 1 file" }],
        isError: false,
        meta: {
          diffs: [{ path: "src/new.ts", oldText: null, newText: "hello" }],
        },
      }),
    ).toEqual({
      card: "diff",
      title: "Apply patch",
      diffs: [{ path: "src/new.ts", oldText: null, newText: "hello" }],
    });
  });

  it("keeps a lifecycle-only patch on the located generic pending card", () => {
    const tool = buildApplyPatchTool(dependencies());
    expect(
      tool.presentCall?.({
        input:
          "*** Begin Patch\n*** Delete File: old.ts\n*** Update File: a.ts\n*** Move to: b.ts\n*** End Patch",
      }),
    ).toEqual({
      card: "generic",
      title: "Apply patch",
      kind: "edit",
      rawInput:
        "*** Begin Patch\n*** Delete File: old.ts\n*** Update File: a.ts\n*** Move to: b.ts\n*** End Patch",
      locations: [{ path: "old.ts" }, { path: "a.ts" }, { path: "b.ts" }],
    });
  });

  it("extracts every path a patch names, and only written paths for announcement", () => {
    const input = `*** Begin Patch\n*** Copy From: a.ts ${ANCHOR}-${ANCHOR}\n*** Update File: b.ts\n*** Move to: c.ts\n*** Delete File: d.ts\n*** End Patch`;
    expect(previewPatch(input).locations).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
    // Copy From is read-only; Cut From and the lifecycle headers are writes.
    expect(writtenPatchPaths(input)).toEqual(["b.ts", "c.ts", "d.ts"]);
    expect(
      writtenPatchPaths(
        `*** Begin Patch\n*** Update File: a.ts\n*** Cut From: source.ts ${ANCHOR}-${ANCHOR}\n*** End Patch`,
      ),
    ).toEqual(["a.ts", "source.ts"]);
  });
});

describe("native file-tool hiding on the 0.2.2-rc.1 surface", () => {
  it("registers read/apply_patch/undo_last_edit (undo on), hides edit/str_replace_editor and keeps write", () => {
    const harness = createHarness();
    installAgentTools(harness.root, harness.agent, undefined, { undo: true });

    const names = harness.visibleToolNames();
    expect(names).toContain("read");
    expect(names).toContain("apply_patch");
    expect(names).toContain("undo_last_edit");
    expect(names).toContain("write");
    expect(names).not.toContain("edit");
    expect(names).not.toContain("str_replace_editor");
    expect(harness.restrictCalls).toEqual([
      { deny: ["edit", "str_replace_editor", "apply_patch"] },
    ]);
    expect(harness.warnings).toEqual([]);
  });

  it("empties tool:edit guidance, serves the write routing brief and strips only hidden SDK members at assembly", async () => {
    const harness = createHarness();
    harness.setSection("tool:write", "BUILT-IN WRITE GUIDANCE");
    harness.setSection("tool:edit", "BUILT-IN EDIT GUIDANCE");
    harness.setSection(
      "tools:sdk",
      [
        "interface ToolArgsMap {",
        "  edit: {",
        "    file: string;",
        "  };",
        "  read: {",
        "    path: string;",
        "  };",
        "  write: {",
        "    content: string;",
        "  };",
        "}",
      ].join("\n"),
    );
    installAgentTools(harness.root, harness.agent);

    const assembly = await harness.assemble();
    const write = assembly.sections.find((section) => section.name === "tool:write");
    const edit = assembly.sections.find((section) => section.name === "tool:edit");
    const apply = assembly.sections.find((section) => section.name === "tool:apply_patch");
    const sdk = assembly.sections.find((section) => section.name === "tools:sdk");
    expect(write?.text).toBe(renderSectionDefault("tool:write"));
    expect(edit?.text).toBe("");
    expect(apply?.text).toContain("apply_patch");
    expect(sdk?.text).not.toContain("  edit:");
    expect(sdk?.text).toContain("  write:");
    expect(sdk?.text).toContain("  read:");
    expect(harness.guards).toHaveLength(1);
    expect(harness.guards[0]?.({ name: "edit" })).toContain("apply_patch");
    expect(harness.guards[0]?.({ name: "str_replace_editor" })).toContain("apply_patch");
    expect(harness.guards[0]?.({ name: "write" })).toBeUndefined();
  });

  it("does not install the hide layer when apply_patch registration fails", async () => {
    const harness = createHarness({ failApplyPatch: true });
    installAgentTools(harness.root, harness.agent, undefined, { undo: true });

    const names = harness.visibleToolNames();
    expect(names).toContain("edit");
    expect(names).toContain("str_replace_editor");
    expect(names).toContain("write");
    expect(names).toContain("read");
    expect(names).toContain("undo_last_edit");
    expect(names).toContain("apply_patch"); // the native fallback stays visible
    expect(harness.restrictCalls).toEqual([]);
    expect(harness.guards).toEqual([]);
    expect(harness.warnings.some((line) => line.includes("apply_patch registration failed"))).toBe(
      true,
    );

    const assembly = await harness.assemble();
    expect(assembly.sections.find((section) => section.name === "tool:edit")?.text).toBeUndefined();
  });

  it("applyPatch=false keeps every native mutation tool and installs no hide layer", () => {
    const harness = createHarness();
    installAgentTools(harness.root, harness.agent, undefined, { applyPatch: false });

    const names = harness.visibleToolNames();
    expect(names).toContain("edit");
    expect(names).toContain("write");
    expect(names).toContain("str_replace_editor");
    expect(names).toContain("apply_patch"); // native apply_patch stays visible
    expect(names).toContain("read"); // hashline read still shadows when read is on
    expect(names).not.toContain("undo_last_edit"); // undo defaults off
    expect(harness.restrictCalls).toEqual([]);
    expect(harness.guards).toEqual([]);
  });

  it("read=false installs no hashline read while apply_patch still hides natives", () => {
    const harness = createHarness();
    installAgentTools(harness.root, harness.agent, undefined, { read: false });

    const names = harness.visibleToolNames();
    expect(names).not.toContain("read"); // hashline read not registered
    expect(names).toContain("apply_patch");
    expect(names).not.toContain("edit");
  });

  it("drops the restriction, the guard and the assembly listener on dispose", async () => {
    const harness = createHarness();
    installAgentTools(harness.root, harness.agent);
    expect(harness.visibleToolNames()).not.toContain("edit");

    harness.dispose();
    expect(harness.visibleToolNames()).toContain("edit");
    expect(harness.restrictCalls).toEqual([]);
    expect(harness.guards).toEqual([]);
    const assembly = await harness.assemble();
    expect(assembly.sections).toEqual([]);
  });

  it("keeps the write hook installed when read is off but apply_patch is on", () => {
    const harness = createHarness();
    installAgentTools(harness.root, harness.agent, undefined, { read: false });
    expect(harness.listenerNames()).toContain("tools/pre-execute");
    expect(harness.listenerNames()).toContain("tools/post-execute");
  });

  it("skips the write hook when neither anchor consumer is enabled", () => {
    const harness = createHarness();
    installAgentTools(harness.root, harness.agent, undefined, { read: false, applyPatch: false });
    expect(harness.listenerNames()).not.toContain("tools/pre-execute");
  });
});

describe("hide helpers", () => {
  it("strips TypeScript member blocks including their doc line", () => {
    const text = [
      "interface ToolArgsMap {",
      "  /** Edit a file. */",
      "  edit: {",
      "    file: string;",
      "  };",
      "  read: {",
      "    path: string;",
      "  };",
      "}",
    ].join("\n");
    expect(stripSdkMembers(text, new Set(["edit"]))).toBe(
      ["interface ToolArgsMap {", "  read: {", "    path: string;", "  };", "}"].join("\n"),
    );
  });

  it("strips Python protocol member blocks", () => {
    const text = [
      "class Tools(Protocol):",
      "    async def edit(self, file: str) -> None:",
      "        ...",
      "    async def read(self, path: str) -> None:",
      "        ...",
    ].join("\n");
    expect(stripSdkMembers(text, new Set(["edit"]))).toBe(
      [
        "class Tools(Protocol):",
        "    async def read(self, path: str) -> None:",
        "        ...",
      ].join("\n"),
    );
  });

  it("returns the same no-op disposer when hiding is off and nothing extra is named", () => {
    const dispose = registerNativeToolHiding(
      { logger: { warn: () => {} } },
      {},
      { toolName: "apply_patch", hideNativeWriteTools: false, hiddenToolNames: [] },
    );
    expect(dispose).toBeTypeOf("function");
    dispose();
  });
});
