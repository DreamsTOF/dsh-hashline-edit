/**
 * Host-plugin acceptance test.
 *
 * Proves the Cordis wiring without booting a real harness: `apply()` listens
 * for `agent/created`, installs exactly the enabled subset of `read` / `apply_patch` / `edit` on
 * the fake agent's own scope, installs once per agent, and unwinds every
 * registration when the agent effect is disposed.
 */
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { describe, expect, it } from "vitest";
import { apply, inject, installAgentTools, name, resolveSwitches } from "./index.js";
import { DEFAULT_BASH_PROXY } from "./bash-proxy.js";

interface RegisteredSection {
  readonly name: string;
  readonly order: number;
  readonly text: unknown;
}

interface FakeAgent {
  readonly agent: Agent;
  toolNames(): string[];
  sectionNames(): string[];
  dispose(): void;
}

interface FakeRoot {
  readonly context: Context;
  readonly warnings: string[];
  fire(agent: Agent): void;
}

function createFakeAgent(id = "agent-1"): FakeAgent {
  const tools = new Map<string, ToolDefinition>();
  const sections = new Map<string, RegisteredSection>();
  const cleanups: Array<() => void> = [];

  const ctx = {
    tools: {
      register(definition: ToolDefinition): () => void {
        if (tools.has(definition.name)) {
          throw new Error(`duplicate tool ${definition.name}`);
        }
        tools.set(definition.name, definition);
        return () => {
          tools.delete(definition.name);
        };
      },
    },
    systemPrompt: {
      section(section: RegisteredSection): () => void {
        if (sections.has(section.name)) {
          throw new Error(`duplicate section ${section.name}`);
        }
        sections.set(section.name, section);
        return () => {
          sections.delete(section.name);
        };
      },
      getSectionOrder(_sectionName: string): number {
        return 1100;
      },
    },
    effect(execute: () => () => void): () => Promise<void> {
      const cleanup = execute();
      cleanups.push(cleanup);
      return async () => {
        while (cleanups.length > 0) cleanups.pop()?.();
      };
    },
    // WHY: the platform lane's write hook subscribes through the agent scope; the fake
    // WHY: only needs the subscription shape, not dispatch.
    on(_event: string, _handler: (...args: unknown[]) => unknown): () => void {
      return () => {};
    },
  };

  return {
    agent: { id, ctx } as unknown as Agent,
    toolNames: () => [...tools.keys()],
    sectionNames: () => [...sections.keys()],
    dispose: () => {
      while (cleanups.length > 0) cleanups.pop()?.();
    },
  };
}

function createFakeRoot(): FakeRoot {
  const handlers: Array<(payload: { agent: Agent }) => void> = [];
  const warnings: string[] = [];
  const context = {
    on(event: string, handler: (payload: { agent: Agent }) => void): () => void {
      if (event === "agent/created") handlers.push(handler);
      return () => {};
    },
    // WHY: `apply` wraps its per-agent teardown in a root effect; the fake only
    // WHY: needs the executor to run so registration side effects happen.
    effect(execute: () => () => void): () => void {
      execute();
      return () => {};
    },
    get(_name: string): unknown {
      return undefined;
    },
    logger: {
      warn(message: string): void {
        warnings.push(message);
      },
    },
  } as unknown as Context;

  return {
    context,
    warnings,
    fire(agent: Agent): void {
      for (const handler of handlers) handler({ agent });
    },
  };
}

describe("dsh-hashline-edit host plugin", () => {
  it("exports the plugin identity the loader reads", () => {
    expect(name).toBe("dsh-hashline-edit");
    expect(inject).toEqual(["agents", "tools", "systemPrompt"]);
  });

  it("defaults to read, apply_patch and the rg grep tool (edit off), and disposes them", () => {
    const root = createFakeRoot();
    apply(root.context);

    const fake = createFakeAgent();
    root.fire(fake.agent);

    expect(fake.toolNames()).toEqual(["read", "apply_patch", "rg"]);
    expect(resolveSwitches({}).writeAutoRead).toBe(false);
    expect(root.warnings).toEqual([]);

    fake.dispose();

    expect(fake.toolNames()).toEqual([]);
    expect(fake.sectionNames()).toEqual([]);
  });

  it("adds edit when the edit switch is on", () => {
    const root = createFakeRoot();
    apply(root.context, { edit: true });

    const fake = createFakeAgent();
    root.fire(fake.agent);

    expect(fake.toolNames()).toEqual(["read", "apply_patch", "edit", "rg"]);

    fake.dispose();
    expect(fake.toolNames()).toEqual([]);
  });

  it("drops the rg tool when the rg switch is off", () => {
    const root = createFakeRoot();
    apply(root.context, { rg: false });

    const fake = createFakeAgent();
    root.fire(fake.agent);

    expect(fake.toolNames()).toEqual(["read", "apply_patch"]);

    fake.dispose();
    expect(fake.toolNames()).toEqual([]);
  });

  it("registers edit alone when apply_patch is off, and nothing when both are off", () => {
    const onlyEdit = createFakeRoot();
    apply(onlyEdit.context, { applyPatch: false, edit: true });
    const first = createFakeAgent("agent-edit-only");
    onlyEdit.fire(first.agent);
    expect(first.toolNames()).toEqual(["read", "edit", "rg"]);
    first.dispose();

    const neither = createFakeRoot();
    apply(neither.context, { applyPatch: false, edit: false });
    const second = createFakeAgent("agent-none");
    neither.fire(second.agent);
    expect(second.toolNames()).toEqual(["read", "rg"]);
    second.dispose();
  });

  it("installs once per agent even when agent/created fires twice", () => {
    const root = createFakeRoot();
    apply(root.context);

    const fake = createFakeAgent();
    root.fire(fake.agent);
    root.fire(fake.agent);

    expect(fake.toolNames()).toEqual(["read", "apply_patch", "rg"]);

    fake.dispose();
    expect(fake.toolNames()).toEqual([]);
  });

  it("installAgentTools is a reusable single-agent entry point", () => {
    const root = createFakeRoot();
    const fake = createFakeAgent("agent-direct");

    installAgentTools(root.context, fake.agent);
    expect(fake.toolNames()).toEqual(["read", "apply_patch", "rg"]);

    fake.dispose();
    expect(fake.toolNames()).toEqual([]);
  });

  it("resolves tools through the standard scoped service proxy", () => {
    const root = createFakeRoot();
    const fake = createFakeAgent("agent-proxy");
    const ctx = fake.agent.ctx as unknown as {
      tools?: unknown;
      get?: (name: string) => unknown;
    };
    const tools = ctx.tools;
    ctx.tools = undefined;
    ctx.get = (name: string) => (name === "tools" ? tools : undefined);

    installAgentTools(root.context, fake.agent);
    expect(fake.toolNames()).toEqual(["read", "apply_patch", "rg"]);
    fake.dispose();
  });

  it("registers no tool at root scope, so a switch cannot leave a stale inherited tool", () => {
    const tools: string[] = [];
    const sections: string[] = [];
    const root = {
      on: () => () => {},
      effect: (execute: () => () => void) => {
        const dispose = execute();
        return () => dispose();
      },
      get: () => undefined,
      logger: { warn: () => {} },
      tools: {
        register(definition: { name: string }) {
          tools.push(definition.name);
          return () => {};
        },
      },
      systemPrompt: {
        section(section: { name: string }) {
          sections.push(section.name);
          return () => {};
        },
      },
    } as unknown as Context;

    apply(root, { read: true, applyPatch: true, edit: true, rg: true });

    // WHY: every tool registers on an agent's own scope. A root registration would survive a
    // WHY: volatile switch change (the loader never re-runs apply for volatile fields), and the
    // WHY: agents would inherit the stale definition after that switch turns the tool off.
    expect(tools).toEqual([]);
    expect(sections).toContain("tool:read");
    expect(sections).toContain("tool:edit");
    expect(sections).toContain("tool:apply_patch");
    expect(sections).toContain("tool:rg");
  });

  it("reads a volatile switch reference", () => {
    const root = createFakeRoot();
    apply(root.context, { read: { get: () => false } as unknown as boolean, edit: true });
    const fake = createFakeAgent();
    root.fire(fake.agent);
    expect(fake.toolNames()).toEqual(["apply_patch", "edit", "rg"]);
  });

  it("falls back when a volatile switch resolves to a non-boolean", () => {
    const root = createFakeRoot();
    apply(root.context, { read: { get: () => "yes" } as unknown as boolean, edit: true });
    const fake = createFakeAgent();
    root.fire(fake.agent);
    expect(fake.toolNames()).toEqual(["read", "apply_patch", "edit", "rg"]);
  });

  it("re-mounts every live agent and the root guidance on a volatile update", () => {
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const rootSections = new Set<string>();
    const root = {
      on: (event: string, handler: (...args: unknown[]) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
      effect: (execute: () => () => void) => {
        execute();
        return () => {};
      },
      get: () => undefined,
      logger: { warn: () => {} },
      systemPrompt: {
        section(section: { name: string }) {
          rootSections.add(section.name);
          return () => rootSections.delete(section.name);
        },
      },
    } as unknown as Context;
    // WHY: the live switch values are volatile references the loader writes in place; the
    // WHY: plugin must read them again on loader/volatile-update instead of keeping its mount.
    let readValue = true;
    let editValue = false;
    apply(root, {
      read: { get: () => readValue } as unknown as boolean,
      edit: { get: () => editValue } as unknown as boolean,
    });
    const fake = createFakeAgent();
    for (const handler of handlers.get("agent/created") ?? []) handler({ agent: fake.agent });
    expect(fake.toolNames()).toEqual(["read", "apply_patch", "rg"]);
    expect(rootSections.has("tool:read")).toBe(true);
    expect(rootSections.has("tool:edit")).toBe(false);

    readValue = false;
    editValue = true;
    for (const handler of handlers.get("loader/volatile-update") ?? []) handler();

    expect(fake.toolNames()).toEqual(["apply_patch", "edit", "rg"]);
    expect(rootSections.has("tool:read")).toBe(false);
    expect(rootSections.has("tool:edit")).toBe(true);
  });

  it("mounts the host-listed agents and unmounts a disposed one", () => {
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const first = createFakeAgent("listed-1");
    const second = createFakeAgent("listed-2");
    const root = {
      on: (event: string, handler: (...args: unknown[]) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
      effect: (execute: () => () => void) => {
        execute();
        return () => {};
      },
      get: (name: string) =>
        name === "agents" ? { list: () => [first.agent, second.agent] } : undefined,
      logger: { warn: () => {} },
    } as unknown as Context;
    apply(root);
    expect(first.toolNames()).toEqual(["read", "apply_patch", "rg"]);
    expect(second.toolNames()).toEqual(["read", "apply_patch", "rg"]);
    for (const handler of handlers.get("agent/disposed") ?? []) handler({ agent: first.agent });
    expect(first.toolNames()).toEqual([]);
  });

  it("installs nothing when every switch is off", () => {
    const root = createFakeRoot();
    apply(root.context, { read: false, applyPatch: false, edit: false, rg: false });
    const fake = createFakeAgent();
    root.fire(fake.agent);
    expect(fake.toolNames()).toEqual([]);
  });

  it("hides the native grep and its brief while the rg tool is on", async () => {
    const denied: string[][] = [];
    const guards: Array<(execution: { name: string }) => string | undefined> = [];
    const assemblies: Array<
      (assembly: unknown, context: unknown, next: () => Promise<unknown>) => Promise<unknown>
    > = [];
    const sections = new Map<string, unknown>();
    const ctx = {
      tools: {
        register: () => () => {},
        get: (toolName: string) => (toolName === "grep" ? {} : undefined),
        restrict: (filter: { deny: readonly string[] }) => {
          denied.push([...filter.deny]);
          return () => {};
        },
        guard: (guard: (execution: { name: string }) => string | undefined) => {
          guards.push(guard);
          return () => {};
        },
      },
      systemPrompt: {
        section: (section: { name: string }) => {
          sections.set(section.name, section);
          return () => {};
        },
        getSectionOrder: () => 1500,
      },
      on: (event: string, handler: never) => {
        if (event === "system-prompt/assemble") assemblies.push(handler);
        return () => {};
      },
      effect: (execute: () => () => void) => {
        const dispose = execute();
        return () => dispose();
      },
    };
    const agent = {
      id: "agent-rg",
      ctx,
      session: { id: "s", header: { cwd: process.cwd() } },
    } as unknown as Agent;
    installAgentTools(createFakeRoot().context, agent);

    // The native search tool the `rg` tool replaces is a DIFFERENT name, so only the deny
    // probe can remove it — and only while the switch is on.
    expect(denied.flat()).toContain("grep");
    expect(sections.has("tool:rg")).toBe(true);
    const guard = guards[0];
    if (guard === undefined) throw new Error("the hide layer must install an execution guard");
    expect(guard({ name: "grep" })).toContain("`rg`");
    expect(guard({ name: "edit" })).toContain("disabled");

    // The native brief describes a tool this profile no longer has; the assembly drops it.
    const handler = assemblies[0];
    if (handler === undefined)
      throw new Error("the hide layer must transform the assembled prompt");
    const assembly = { sections: [{ name: "tool:grep", text: "Use the grep tool." }] };
    await handler(assembly, undefined, async () => assembly);
    expect(assembly.sections[0]?.text).toBe("");
  });

  it("warns and keeps going when an agent has no tools registry", () => {
    const root = createFakeRoot();
    apply(root.context);
    root.fire({ id: "broken", ctx: {} } as unknown as Agent);
    expect(root.warnings.some((line) => line.includes("failed to install tools"))).toBe(true);
  });

  it("treats an unreachable agent service as no live agents", () => {
    const root = createFakeRoot();
    (root.context as unknown as { get: (name: string) => unknown }).get = (name) => {
      if (name === "agents") throw new Error("agents gone");
      return undefined;
    };
    expect(() => apply(root.context)).not.toThrow();
  });
  it("resolves outputFormat with a volatile value and the anchored default", () => {
    expect(resolveSwitches({}).outputFormat).toBe("anchored");
    expect(resolveSwitches({ outputFormat: "native" }).outputFormat).toBe("native");
    expect(resolveSwitches({ outputFormat: "bogus" as never }).outputFormat).toBe("anchored");
    expect(resolveSwitches({ outputFormat: { get: () => "native" } as never }).outputFormat).toBe(
      "native",
    );
    expect(resolveSwitches({ outputFormat: { get: () => 7 } as never }).outputFormat).toBe(
      "anchored",
    );
  });
  it("resolves bashProxy with the local mixed-port default and volatile values", () => {
    expect(resolveSwitches({}).bashProxy).toBe(DEFAULT_BASH_PROXY);
    expect(resolveSwitches({ bashProxy: "http://127.0.0.1:7890" }).bashProxy).toBe(
      "http://127.0.0.1:7890",
    );
    expect(resolveSwitches({ bashProxy: "" }).bashProxy).toBe("");
    expect(resolveSwitches({ bashProxy: { get: () => "127.0.0.1:7897" } as never }).bashProxy).toBe(
      "127.0.0.1:7897",
    );
    expect(resolveSwitches({ bashProxy: { get: () => 7 } as never }).bashProxy).toBe(
      DEFAULT_BASH_PROXY,
    );
  });
  it("warns once when bashProxy is not a valid http(s) proxy URL", () => {
    const root = createFakeRoot();
    apply(root.context, { bashProxy: "socks5://127.0.0.1:7897" });
    expect(root.warnings.filter((line) => line.includes("bashProxy"))).toEqual([
      "dsh-hashline-edit: bashProxy is not a valid http(s) proxy URL; the bundled msys_bash keeps the inherited proxy environment",
    ]);
    const valid = createFakeRoot();
    apply(valid.context, { bashProxy: "127.0.0.1:7897" });
    expect(valid.warnings.filter((line) => line.includes("bashProxy"))).toEqual([]);
  });
});
