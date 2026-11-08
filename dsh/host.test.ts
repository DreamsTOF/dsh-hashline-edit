/**
 * Host-plugin acceptance test.
 *
 * Proves the Cordis wiring without booting a real harness: `apply()` listens
 * for `agent/created`, installs exactly `read` / `apply_patch` / `undo_last_edit` on
 * the fake agent's own scope, installs once per agent, and unwinds every
 * registration when the agent effect is disposed.
 */
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { describe, expect, it } from "vitest";
import { apply, inject, installAgentTools, name } from "./index.js";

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

  it("defaults to read + apply_patch only (undo off), and disposes them", () => {
    const root = createFakeRoot();
    apply(root.context);

    const fake = createFakeAgent();
    root.fire(fake.agent);

    expect(fake.toolNames()).toEqual(["read", "apply_patch"]);
    expect(root.warnings).toEqual([]);

    fake.dispose();

    expect(fake.toolNames()).toEqual([]);
    expect(fake.sectionNames()).toEqual([]);
  });

  it("adds undo_last_edit when the undo switch is on", () => {
    const root = createFakeRoot();
    apply(root.context, { undo: true });

    const fake = createFakeAgent();
    root.fire(fake.agent);

    expect(fake.toolNames()).toEqual(["read", "apply_patch", "undo_last_edit"]);

    fake.dispose();
    expect(fake.toolNames()).toEqual([]);
  });

  it("installs once per agent even when agent/created fires twice", () => {
    const root = createFakeRoot();
    apply(root.context);

    const fake = createFakeAgent();
    root.fire(fake.agent);
    root.fire(fake.agent);

    expect(fake.toolNames()).toEqual(["read", "apply_patch"]);

    fake.dispose();
    expect(fake.toolNames()).toEqual([]);
  });

  it("installAgentTools is a reusable single-agent entry point", () => {
    const root = createFakeRoot();
    const fake = createFakeAgent("agent-direct");

    installAgentTools(root.context, fake.agent);
    expect(fake.toolNames()).toEqual(["read", "apply_patch"]);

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
    expect(fake.toolNames()).toEqual(["read", "apply_patch"]);
    fake.dispose();
  });
});
