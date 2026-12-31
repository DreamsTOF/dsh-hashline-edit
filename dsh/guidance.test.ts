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

  it("renders every known section's compiled default", () => {
    for (const name of ["tool:read", "tool:rg", "tool:write", "tool:apply_patch", "tool:edit"]) {
      expect(renderSectionDefault(name).length).toBeGreaterThan(0);
    }
  });

  it("renders the native rg brief in native format and ignores the format for other sections", () => {
    const nativeRg = renderSectionDefault("tool:rg", "native");
    expect(nativeRg).not.toBe(renderSectionDefault("tool:rg"));
    expect(nativeRg).toContain("old_string");
    for (const name of ["tool:read", "tool:write", "tool:apply_patch", "tool:edit"]) {
      expect(renderSectionDefault(name, "native")).toBe(renderSectionDefault(name));
    }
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

  it("registers every enabled section with its compiled anchored text", () => {
    const { registry, registered } = fakeRegistry();
    registerGuidanceSections(fakeRoot(), ctxWithSystemPrompt(registry), {
      read: true,
      applyPatch: true,
      edit: true,
      rg: true,
    });
    for (const section of registered) {
      expect(section.text).toBe(renderSectionDefault(section.name));
    }
  });

  it("registers nothing when every hashline tool is off", () => {
    const { registry, registered } = fakeRegistry();
    registerGuidanceSections(fakeRoot(), ctxWithSystemPrompt(registry), {
      read: false,
      applyPatch: false,
      edit: false,
      rg: false,
    });
    expect(registered).toEqual([]);
  });

  it("registers only the native rg brief in native format", () => {
    const { registry, registered } = fakeRegistry();
    registerGuidanceSections(fakeRoot(), ctxWithSystemPrompt(registry), {
      read: false,
      applyPatch: false,
      edit: false,
      rg: true,
      outputFormat: "native",
    });
    expect(registered.map((section) => section.name)).toEqual(["tool:rg"]);
    expect(registered[0]?.text).toBe(renderSectionDefault("tool:rg", "native"));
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
