import { describe, expect, it } from "vitest";
import type { Context } from "@deepseek-ai/cordis";

import { GUIDANCE_SECTIONS, registerGuidanceSections, renderSectionDefault } from "./guidance.js";

interface CapturedSection {
  name: string;
  order: number;
  text: unknown;
}

function fakeRoot(log?: { warnings: string[] }): Context {
  return (log
    ? { logger: { warn: (message: string) => log.warnings.push(message) } }
    : {}) as unknown as Context;
}

function fakeRegistry(options: { getSectionOrder?: (name: string) => number } = {}): {
  registry: object;
  registered: CapturedSection[];
} {
  const registered: CapturedSection[] = [];
  const registry: Record<string, unknown> = {
    section(section: CapturedSection) {
      registered.push(section);
      return () => {};
    },
  };
  if (options.getSectionOrder) registry.getSectionOrder = options.getSectionOrder;
  return { registry, registered };
}

function ctxWithSystemPrompt(registry: object): Context {
  return { systemPrompt: registry } as unknown as Context;
}

describe("compiled defaults", () => {
  it("renders bullets only, with no intro paragraph, for every section", () => {
    for (const section of GUIDANCE_SECTIONS) {
      const text = section.renderDefault();
      expect(text.length).toBeGreaterThan(0);
      expect(text.startsWith("- ")).toBe(true);
      expect(text).not.toContain("\n\n");
    }
  });

  it("steers the model toward served-anchor identity hunks in the guidelines", () => {
    const text = renderSectionDefault("tool:apply_patch");
    expect(text).toContain("- apply_patch: an identity hunk is");
    expect(text).toContain("- apply_patch: served beats text");
  });

  it("throws for an unknown section name", () => {
    expect(() => renderSectionDefault("tool:nope")).toThrow(/unknown guidance section/);
  });
});

describe("registerGuidanceSections (static bundled text)", () => {
  it("registers every section with its compiled text and default order", () => {
    const { registry, registered } = fakeRegistry();
    const dispose = registerGuidanceSections(fakeRoot(), ctxWithSystemPrompt(registry));
    expect(registered.map((section) => section.name)).toEqual(
      GUIDANCE_SECTIONS.map((section) => section.name),
    );
    for (const section of GUIDANCE_SECTIONS) {
      const row = registered.find((candidate) => candidate.name === section.name);
      expect(row?.text).toBe(section.renderDefault());
      expect(row?.order).toBe(section.defaultOrder);
    }
    expect(typeof dispose).toBe("function");
    dispose();
  });

  it("honors the enabled toggles", () => {
    const { registry, registered } = fakeRegistry();
    registerGuidanceSections(fakeRoot(), ctxWithSystemPrompt(registry), {
      read: true,
      applyPatch: false,
      edit: false,
    });
    expect(registered.map((section) => section.name)).toEqual(["tool:read"]);
  });
  it("registers tool:edit only when the edit switch is on", () => {
    const { registry, registered } = fakeRegistry();
    registerGuidanceSections(fakeRoot(), ctxWithSystemPrompt(registry), {
      read: false,
      applyPatch: false,
      edit: true,
    });
    expect(registered.map((section) => section.name)).toEqual(["tool:write", "tool:edit"]);
  });

  it("registers tool:rg only when the rg switch is on", () => {
    const { registry, registered } = fakeRegistry();
    registerGuidanceSections(fakeRoot(), ctxWithSystemPrompt(registry), {
      read: false,
      applyPatch: false,
      edit: false,
      rg: true,
    });
    expect(registered.map((section) => section.name)).toEqual(["tool:rg"]);
  });

  it("places tool:rg in the native grep slot", () => {
    const { registry, registered } = fakeRegistry({
      getSectionOrder: (name) => (name === "TOOL_GREP" ? 1500 : Number.NaN),
    });
    registerGuidanceSections(fakeRoot(), ctxWithSystemPrompt(registry), {
      read: false,
      applyPatch: false,
      edit: false,
      rg: true,
    });
    expect(registered[0]?.order).toBe(1500);
  });

  it("uses the live harness slot order when the registry exposes it", () => {
    const { registry, registered } = fakeRegistry({
      getSectionOrder: (name) => (name === "TOOL_READ" ? 12 : Number.NaN),
    });
    registerGuidanceSections(fakeRoot(), ctxWithSystemPrompt(registry));
    expect(registered.find((section) => section.name === "tool:read")?.order).toBe(12);
    expect(registered.find((section) => section.name === "tool:apply_patch")?.order).toBe(1350);
  });

  it("warns and installs nothing when no systemPrompt registry is reachable", () => {
    const log = { warnings: [] as string[] };
    const dispose = registerGuidanceSections(fakeRoot(log), {} as Context);
    expect(
      log.warnings.some((warning) => warning.includes("systemPrompt registry unavailable")),
    ).toBe(true);
    expect(typeof dispose).toBe("function");
    dispose();
  });
});
