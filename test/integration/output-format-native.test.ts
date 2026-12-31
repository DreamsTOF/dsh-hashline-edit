/**
 * Acceptance for the volatile `outputFormat` key (`"anchored" | "native"`).
 *
 * WHY this file sits at the integration layer: the unit suites prove each seam on its own.
 * This suite drives `installAgentTools`, the wiring `dsh/index.ts` installs, against a
 * recording fake agent and proves the two mounts:
 *
 * - `anchored` registers the hashline `read` / `apply_patch` / `edit` / `rg` surface, hides
 *   the native editors and injects its guidance;
 * - `native` hands the file editors to the host (no `read` / `apply_patch` / `edit`, no
 *   native-editor hide, no guidance for them, no write/shell hook), while `rg` stays
 *   registered in both formats and replaces the native `grep` (the only hidden tool).
 *
 * @module dsh-hashline-edit/test/integration/output-format-native.test
 */
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { describe, expect, it } from "vitest";

import { installAgentTools, resolveSwitches } from "../../dsh/index.js";
import {
  DEFAULT_OUTPUT_FORMAT,
  OUTPUT_FORMATS,
  outputFormatValue,
} from "../../dsh/output-format.js";

/** A root scope that tolerates the mount-time lookups the install path performs. */
function fakeRoot(): { context: Context; warnings: string[] } {
  const warnings: string[] = [];
  const context = {
    get: () => undefined,
    effect: (execute: () => () => void) => {
      execute();
      return () => {};
    },
    logger: { warn: (message: string) => warnings.push(message) },
  } as unknown as Context;
  return { context, warnings };
}

interface Recording {
  readonly agent: Agent;
  readonly tools: Map<string, ToolDefinition>;
  readonly sections: Map<string, unknown>;
  readonly denies: string[][];
  readonly guards: Array<(execution: { name: string }) => string | undefined>;
  readonly listeners: Array<{ readonly event: string; readonly handler: unknown }>;
  readonly dispose: () => void;
}

function recordingAgent(): Recording {
  const tools = new Map<string, ToolDefinition>();
  const sections = new Map<string, unknown>();
  const denies: string[][] = [];
  const guards: Recording["guards"] = [];
  const listeners: Recording["listeners"] = [];
  const cleanups: Array<() => void> = [];
  const ctx = {
    tools: {
      register(definition: ToolDefinition): () => void {
        if (tools.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
        tools.set(definition.name, definition);
        return () => {
          tools.delete(definition.name);
        };
      },
      restrict(filter: { deny: readonly string[] }): () => void {
        denies.push([...filter.deny]);
        return () => {};
      },
      guard(guard: (execution: { name: string }) => string | undefined): () => void {
        guards.push(guard);
        return () => {};
      },
    },
    systemPrompt: {
      section(section: { name: string; text: unknown }): () => void {
        if (sections.has(section.name)) throw new Error(`duplicate section ${section.name}`);
        sections.set(section.name, section);
        return () => {
          sections.delete(section.name);
        };
      },
      getSectionOrder: () => Number.NaN,
    },
    on(event: string, handler: unknown): () => void {
      listeners.push({ event, handler });
      return () => {};
    },
    effect(execute: () => () => void): () => void {
      const cleanup = execute();
      cleanups.push(cleanup);
      return () => {};
    },
  };
  return {
    agent: {
      id: "agent-format",
      ctx,
      session: { id: "s", header: { cwd: process.cwd() } },
    } as unknown as Agent,
    tools,
    sections,
    denies,
    guards,
    listeners,
    dispose: () => {
      while (cleanups.length > 0) cleanups.pop()?.();
    },
  };
}

describe("outputFormat resolution", () => {
  it("supports anchored and native with anchored as the default", () => {
    expect(OUTPUT_FORMATS).toEqual(["anchored", "native"]);
    expect(DEFAULT_OUTPUT_FORMAT).toBe("anchored");
    expect(resolveSwitches({}).outputFormat).toBe("anchored");
    expect(resolveSwitches({ outputFormat: "native" }).outputFormat).toBe("native");
    expect(resolveSwitches({ outputFormat: "bogus" as never }).outputFormat).toBe("anchored");
    expect(resolveSwitches({ outputFormat: { get: () => "native" } as never }).outputFormat).toBe(
      "native",
    );
    expect(resolveSwitches({ outputFormat: { get: () => 7 } as never }).outputFormat).toBe(
      "anchored",
    );
    expect(outputFormatValue(undefined)).toBe("anchored");
    expect(outputFormatValue({ get: () => "native" })).toBe("native");
  });
});

describe("outputFormat: native hands the file editors to the host but keeps rg", () => {
  it("registers only rg, hides only grep and installs no other guidance or hooks", () => {
    const root = fakeRoot();
    const rec = recordingAgent();
    // Every anchored switch is on, so only the format suppresses read/edit/apply_patch.
    installAgentTools(root.context, rec.agent, undefined, {
      read: true,
      applyPatch: true,
      edit: true,
      rg: true,
      writeAutoRead: true,
      outputFormat: "native",
    });

    expect([...rec.tools.keys()]).toEqual(["rg"]);
    expect([...rec.sections.keys()]).toEqual(["tool:rg"]);
    // The native grep is the only hidden tool; the native editors stay visible for the host.
    expect(rec.denies).toEqual([["grep"]]);
    expect(rec.guards).toHaveLength(1);
    const guard = rec.guards[0];
    if (guard === undefined) throw new Error("the rg hide layer must install an execution guard");
    expect(guard({ name: "grep" })).toContain("`rg`");
    expect(guard({ name: "edit" })).toBeUndefined();
    expect(guard({ name: "apply_patch" })).toBeUndefined();
    // Only the hide layer's assembly listener exists: no write hook (`tools/pre-execute`,
    // `tools/post-execute`) and no shell hook.
    expect(rec.listeners.map((entry) => entry.event)).toEqual(["system-prompt/assemble"]);
    const rgSection = rec.sections.get("tool:rg") as { text?: unknown } | undefined;
    expect(String(rgSection?.text)).toContain("old_string");
    expect(root.warnings).toEqual([]);
    rec.dispose();
  });

  it("with rg off, registers nothing, hides nothing and installs no hooks", () => {
    const root = fakeRoot();
    const rec = recordingAgent();
    installAgentTools(root.context, rec.agent, undefined, {
      read: true,
      applyPatch: true,
      edit: true,
      rg: false,
      writeAutoRead: true,
      outputFormat: "native",
    });

    expect([...rec.tools.keys()]).toEqual([]);
    expect([...rec.sections.keys()]).toEqual([]);
    expect(rec.denies).toEqual([]);
    expect(rec.guards).toEqual([]);
    expect(rec.listeners).toEqual([]);
    expect(root.warnings).toEqual([]);
    rec.dispose();
  });

  it("anchored still registers the hashline surface, hides the native editors and injects guidance", () => {
    const root = fakeRoot();
    const rec = recordingAgent();
    installAgentTools(root.context, rec.agent, undefined, { outputFormat: "anchored" });

    expect([...rec.tools.keys()]).toEqual(["read", "apply_patch", "rg"]);
    expect(rec.sections.has("tool:read")).toBe(true);
    expect(rec.sections.has("tool:apply_patch")).toBe(true);
    expect(rec.sections.has("tool:rg")).toBe(true);
    expect(rec.denies.flat()).toEqual(
      expect.arrayContaining(["apply_patch", "edit", "str_replace_editor", "grep"]),
    );
    expect(rec.guards).toHaveLength(1);
    expect(rec.listeners.map((entry) => entry.event)).toEqual(
      expect.arrayContaining(["tools/pre-execute", "tools/post-execute", "system-prompt/assemble"]),
    );
    rec.dispose();
  });

  it("a volatile native value stops the mount on the next install", () => {
    const root = fakeRoot();
    const anchored = recordingAgent();
    installAgentTools(root.context, anchored.agent, undefined, { outputFormat: "anchored" });
    expect(anchored.tools.size).toBeGreaterThan(0);
    anchored.dispose();

    const native = recordingAgent();
    installAgentTools(root.context, native.agent, undefined, {
      outputFormat: { get: () => "native" } as unknown as never,
    });
    expect([...native.tools.keys()]).toEqual(["rg"]);
    expect(native.denies).toEqual([["grep"]]);
    native.dispose();
  });
});
