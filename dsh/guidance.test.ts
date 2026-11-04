/**
 * Guidance tests: the pure override parser, the compiled defaults, per-preset
 * resolution, home materialization, and the host registration seam.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  composeSections,
  DEFAULT_PRESETS,
  ensurePresetGuidance,
  FALLBACK_PRESET_ID,
  GUIDANCE_SECTIONS,
  guidanceHomeDir,
  isBlankOverride,
  parseSectionFile,
  registerGuidanceSections,
  renderSectionDefault,
  resolveSection,
} from "./guidance.js";

const cleaners: Array<() => Promise<void>> = [];
const savedDshHome = process.env.DSH_HOME;

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  // WHY: registration kicks off guidance materialization asynchronously, so cleanup can race one last write (ENOTEMPTY on Windows); retry briefly, a leftover temp directory is untidy rather than harmful.
  cleaners.push(async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        await rm(dir, { recursive: true, force: true });
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  });
  return dir;
}

function restoreDshHome(): void {
  if (savedDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = savedDshHome;
}

beforeEach(() => {
  restoreDshHome();
});

afterEach(async () => {
  restoreDshHome();
  while (cleaners.length > 0) {
    const clean = cleaners.pop();
    if (clean !== undefined) await clean();
  }
});

interface RegisteredSection {
  name: string;
  order: number;
  text: string | ((context: unknown) => string);
}

function fakeAgent(options: {
  withOrder: boolean;
  orders?: Readonly<Record<string, number>>;
  warnings?: string[];
}): { ctx: Context; sections: Map<string, RegisteredSection> } {
  const sections = new Map<string, RegisteredSection>();
  const registry: Record<string, unknown> = {
    section(section: RegisteredSection): () => void {
      if (sections.has(section.name)) throw new Error(`duplicate section ${section.name}`);
      sections.set(section.name, section);
      return () => {
        sections.delete(section.name);
      };
    },
  };
  if (options.withOrder) {
    registry.getSectionOrder = (name: string): number => {
      const order = options.orders?.[name];
      if (order === undefined) throw new Error(`unknown slot ${name}`);
      return order;
    };
  }
  return { ctx: { systemPrompt: registry } as unknown as Context, sections };
}

/**
 * Resolve one registered section's text the way the harness does: through the provider the
 * registration installed, which is what makes an edited override file visible to the next step.
 * @param sections - the fake registry's registered sections.
 * @param name - the section name to resolve.
 * @returns the text the model would see on this assembly.
 */
function registeredText(sections: Map<string, RegisteredSection>, name: string): string {
  const section = sections.get(name);
  if (section === undefined) throw new Error(`section ${name} is not registered`);
  return typeof section.text === "function" ? section.text({}) : section.text;
}

/**
 * Save one override file the way an editor does: write it beside the target, then swap it in. A
 * registration kicks off an asynchronous materialization pass that heals a file it reads as BLANK,
 * and a plain `writeFile` is observable mid-truncate by that pass; the swap leaves no such state,
 * and the retry rides out a handle the pass still holds on Windows.
 * @param path - the override file's absolute path.
 * @param text - the new body.
 */
async function saveOverride(path: string, text: string): Promise<void> {
  await writeFile(`${path}.tmp`, text, "utf-8");
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(`${path}.tmp`, path);
      return;
    } catch (error) {
      if (attempt >= 9) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

function fakeRoot(options: { presetId?: string; warnings?: string[] }): Context {
  return {
    get(name: string): unknown {
      if (name === "agentPresets" && options.presetId !== undefined) {
        return { composedPreset: () => options.presetId };
      }
      return undefined;
    },
    logger: {
      warn(message: string): void {
        options.warnings?.push(message);
      },
    },
  } as unknown as Context;
}

describe("parseSectionFile", () => {
  it("treats a file without a fence as pure prose", () => {
    expect(parseSectionFile("plain guidance\n\nmore")).toEqual({
      text: "plain guidance\n\nmore",
    });
  });

  it("reads an order fence and drops the seeded blank line after it", () => {
    expect(parseSectionFile("---\norder: 42\n---\n\nbody line\n")).toEqual({
      order: 42,
      text: "body line\n",
    });
  });

  it("accepts a keyless fence as a deliberate blank override", () => {
    expect(parseSectionFile("---\n---\n")).toEqual({ text: "" });
  });

  it("tolerates CRLF fences", () => {
    expect(parseSectionFile("---\r\norder: 7\r\n---\r\n\r\nbody")).toEqual({
      order: 7,
      text: "body",
    });
  });

  it("reports a missing closing fence as malformed", () => {
    const parsed = parseSectionFile("---\norder: 3\nbody");
    expect(parsed.malformed).toBe(true);
    expect(parsed.reason).toBe("missing closing fence");
  });

  it("reports a non-integer order and an unknown key as malformed", () => {
    expect(parseSectionFile("---\norder: three\n---\nbody").reason).toBe(
      "non-integer order 'three'",
    );
    expect(parseSectionFile("---\nweight: 3\n---\nbody").reason).toBe("unknown key 'weight'");
  });
});

describe("isBlankOverride", () => {
  it("is true only for whitespace with no fence (the 'use the default' spelling)", () => {
    expect(isBlankOverride("")).toBe(true);
    expect(isBlankOverride("  \n\t\n")).toBe(true);
    expect(isBlankOverride("---\n---\n")).toBe(false);
    expect(isBlankOverride("body")).toBe(false);
    expect(isBlankOverride("---\norder: x\n---\nbody")).toBe(false);
  });
});

describe("compiled defaults", () => {
  it("renders the pi guidance as an intro plus bullets for every section", () => {
    const read = renderSectionDefault("tool:read");
    expect(read).toContain("HASH│content");
    expect(read).toContain("\n- read:");
    const edit = renderSectionDefault("tool:apply_patch");
    expect(edit).toContain("input");
    expect(edit).toContain("\n- apply_patch:");
    const undo = renderSectionDefault("tool:undo_last_edit");
    expect(undo).toContain("undo_last_edit");
    expect(undo).toContain("\n- undo_last_edit:");
  });

  it("throws for an unknown section name", () => {
    expect(() => renderSectionDefault("tool:nope")).toThrowError(
      "unknown guidance section: tool:nope",
    );
  });

  it("resolves defaults when there is no preset layer", async () => {
    const homeDir = await tempDir("dsh-guidance-");
    const sections = composeSections(undefined, homeDir);
    expect(sections.map((section) => section.name)).toEqual([
      "tool:read",
      "tool:apply_patch",
      "tool:undo_last_edit",
    ]);
    expect(sections.map((section) => section.order)).toEqual([1100, 1350, 1360]);
    expect(sections[0]?.text).toBe(renderSectionDefault("tool:read"));
    for (const section of sections) expect(section.malformed).toBeUndefined();
  });

  it("lets the live harness slot override the compiled order", async () => {
    const homeDir = await tempDir("dsh-guidance-");
    const sections = composeSections(undefined, homeDir, (section) => section.defaultOrder + 5);
    expect(sections.map((section) => section.order)).toEqual([1105, 1355, 1365]);
  });
});

describe("per-preset resolution", () => {
  it("lets an override file win, including its front-matter order", async () => {
    const homeDir = await tempDir("dsh-guidance-");
    await mkdir(join(homeDir, "standard"), { recursive: true });
    await writeFile(join(homeDir, "standard", "read.md"), "---\norder: 42\n---\n\nCUSTOM READ");
    const sections = composeSections("standard", homeDir);
    const read = sections.find((section) => section.name === "tool:read");
    expect(read?.order).toBe(42);
    expect(read?.text).toBe("CUSTOM READ");
    expect(sections.find((section) => section.name === "tool:apply_patch")?.text).toBe(
      renderSectionDefault("tool:apply_patch"),
    );
  });

  it("falls back to the compiled default for a blank override", async () => {
    const homeDir = await tempDir("dsh-guidance-");
    await mkdir(join(homeDir, "standard"), { recursive: true });
    await writeFile(join(homeDir, "standard", "apply-patch.md"), "   \n\n");
    const edit = composeSections("standard", homeDir).find((s) => s.name === "tool:apply_patch");
    expect(edit?.text).toBe(renderSectionDefault("tool:apply_patch"));
    expect(edit?.order).toBe(1350);
  });

  it("reports a malformed override and serves the compiled default instead", async () => {
    const homeDir = await tempDir("dsh-guidance-");
    await mkdir(join(homeDir, "standard"), { recursive: true });
    const file = join(homeDir, "standard", "read.md");
    await writeFile(file, "---\norder: nope\n---\n\nCUSTOM");
    const read = composeSections("standard", homeDir).find((s) => s.name === "tool:read");
    expect(read?.text).toBe(renderSectionDefault("tool:read"));
    expect(read?.malformed).toEqual({ file, reason: "non-integer order 'nope'" });
  });

  it("keeps prose (no fence) as the whole override text", async () => {
    const homeDir = await tempDir("dsh-guidance-");
    await mkdir(join(homeDir, "standard"), { recursive: true });
    await writeFile(join(homeDir, "standard", "undo_last_edit.md"), "my undo words");
    const undo = composeSections("standard", homeDir).find((s) => s.name === "tool:undo_last_edit");
    expect(undo?.text).toBe("my undo words");
    expect(undo?.order).toBe(1360);
  });

  it("ignores an unknown preset directory and refuses an unknown section", async () => {
    const homeDir = await tempDir("dsh-guidance-");
    expect(
      composeSections("no-such-preset", homeDir).find((s) => s.name === "tool:read")?.text,
    ).toBe(renderSectionDefault("tool:read"));
    expect(() => resolveSection("tool:nope", { homeDir })).toThrowError(
      "unknown guidance section: tool:nope",
    );
  });
});

describe("ensurePresetGuidance", () => {
  it("seeds every shipped preset with three sections and the READMEs", async () => {
    const homeDir = await tempDir("dsh-guidance-home-");
    await ensurePresetGuidance(homeDir);
    for (const preset of DEFAULT_PRESETS) {
      for (const section of GUIDANCE_SECTIONS) {
        const path = join(homeDir, preset, section.file);
        expect(existsSync(path), path).toBe(true);
        const content = await readFile(path, "utf-8");
        expect(content.startsWith(`---\norder: ${section.defaultOrder}\n---\n\n`)).toBe(true);
        expect(content).toContain(section.renderDefault());
      }
    }
    expect(existsSync(join(homeDir, "README.md"))).toBe(true);
    expect(existsSync(join(homeDir, "README.zh.md"))).toBe(true);
  });

  it("never overwrites a user-edited file", async () => {
    const homeDir = await tempDir("dsh-guidance-home-");
    await ensurePresetGuidance(homeDir);
    const path = join(homeDir, "standard", "read.md");
    await writeFile(path, "USER EDIT");
    await ensurePresetGuidance(homeDir);
    expect(await readFile(path, "utf-8")).toBe("USER EDIT");
  });

  it("heals a blank override file and does not fabricate custom preset files", async () => {
    const homeDir = await tempDir("dsh-guidance-home-");
    await mkdir(join(homeDir, "ptc"), { recursive: true });
    await writeFile(join(homeDir, "ptc", "apply-patch.md"), "   \n");
    await mkdir(join(homeDir, "custom"), { recursive: true });
    await writeFile(join(homeDir, "custom", "read.md"), "\n");
    await ensurePresetGuidance(homeDir);

    const healed = await readFile(join(homeDir, "ptc", "apply-patch.md"), "utf-8");
    expect(healed.startsWith("---\norder: 1350\n---\n")).toBe(true);
    expect(await readFile(join(homeDir, "custom", "read.md"), "utf-8")).toContain(
      "---\norder: 1100\n---",
    );
    expect(existsSync(join(homeDir, "custom", "apply-patch.md"))).toBe(false);
  });
});

describe("guidanceHomeDir", () => {
  it("resolves the plugin home under the dsh home", () => {
    const home = guidanceHomeDir({ DSH_HOME: join(tmpdir(), "dsh-home-probe") });
    expect(home.endsWith(join("plugins", "dsh-hashline-edit", "guidance"))).toBe(true);
    expect(home).toContain("dsh-home-probe");
  });
});

describe("registerGuidanceSections", () => {
  it("registers the three sections, honoring an override file's text and order", async () => {
    const dshHome = await tempDir("dsh-home-");
    process.env.DSH_HOME = dshHome;
    const home = guidanceHomeDir();
    await ensurePresetGuidance(home);
    await saveOverride(
      join(home, "standard", "apply-patch.md"),
      "---\norder: 77\n---\n\nOVERRIDE EDIT",
    );

    const warnings: string[] = [];
    const root = fakeRoot({ presetId: "standard", warnings });
    const agent = fakeAgent({ withOrder: true, orders: { TOOL_READ: 900, TOOL_APPLY_PATCH: 950 } });
    const dispose = registerGuidanceSections(root, agent.ctx);

    expect([...agent.sections.keys()].sort()).toEqual([
      "tool:apply_patch",
      "tool:read",
      "tool:undo_last_edit",
    ]);
    expect(agent.sections.get("tool:apply_patch")?.name).toBe("tool:apply_patch");
    expect(agent.sections.get("tool:apply_patch")?.order).toBe(77);
    expect(registeredText(agent.sections, "tool:apply_patch")).toBe("OVERRIDE EDIT");
    // WHY: the seeded read.md carries its compiled order, so the file wins over the slot.
    expect(agent.sections.get("tool:read")?.order).toBe(1100);
    expect(registeredText(agent.sections, "tool:read")).toBe(renderSectionDefault("tool:read"));
    expect(agent.sections.get("tool:undo_last_edit")?.order).toBe(1360);
    expect(warnings).toEqual([]);

    dispose();
    expect(agent.sections.size).toBe(0);
  });

  it("uses the live harness slot order for a preset with no override files", async () => {
    const dshHome = await tempDir("dsh-home-");
    process.env.DSH_HOME = dshHome;
    const warnings: string[] = [];
    const root = fakeRoot({ presetId: "custom", warnings });
    const agent = fakeAgent({ withOrder: true, orders: { TOOL_READ: 900, TOOL_APPLY_PATCH: 950 } });
    const dispose = registerGuidanceSections(root, agent.ctx);
    expect(agent.sections.get("tool:read")?.order).toBe(900);
    expect(agent.sections.get("tool:apply_patch")?.order).toBe(950);
    // WHY: the undo section owns no harness slot and keeps its compiled order.
    expect(agent.sections.get("tool:undo_last_edit")?.order).toBe(1360);
    expect(registeredText(agent.sections, "tool:read")).toBe(renderSectionDefault("tool:read"));
    expect(warnings).toEqual([]);
    dispose();
  });

  it("keeps compiled orders when the registry predates getSectionOrder", async () => {
    const dshHome = await tempDir("dsh-home-");
    process.env.DSH_HOME = dshHome;
    const warnings: string[] = [];
    const agent = fakeAgent({ withOrder: false });
    const dispose = registerGuidanceSections(fakeRoot({ warnings }), agent.ctx);
    expect([...agent.sections.values()].map((section) => section.order)).toEqual([
      1100, 1350, 1360,
    ]);
    expect(warnings).toEqual([]);
    dispose();
  });

  it("warns and installs nothing when no systemPrompt registry is reachable", () => {
    const warnings: string[] = [];
    const root = {
      logger: { warn: (message: string) => warnings.push(message) },
    } as unknown as Context;
    const dispose = registerGuidanceSections(root, root);
    expect(warnings[0]).toContain("systemPrompt registry unavailable");
    expect(dispose).toBeTypeOf("function");
    dispose();
  });

  it("seeds and resolves the fallback preset when agentPresets is absent", async () => {
    const dshHome = await tempDir("dsh-home-");
    process.env.DSH_HOME = dshHome;
    const home = guidanceHomeDir();
    const warnings: string[] = [];

    // No agentPresets service: the stable fallback preset still materializes.
    const first = fakeAgent({ withOrder: false });
    const disposeFirst = registerGuidanceSections(fakeRoot({ warnings }), first.ctx);
    await vi.waitFor(() => {
      for (const section of GUIDANCE_SECTIONS) {
        expect(existsSync(join(home, FALLBACK_PRESET_ID, section.file)), section.file).toBe(true);
      }
    });
    expect(registeredText(first.sections, "tool:read")).toBe(renderSectionDefault("tool:read"));
    disposeFirst();

    // A user override in the fallback directory reaches the next registration.
    await saveOverride(join(home, FALLBACK_PRESET_ID, "read.md"), "FALLBACK OVERRIDE");
    const second = fakeAgent({ withOrder: false });
    const disposeSecond = registerGuidanceSections(fakeRoot({ warnings }), second.ctx);
    expect(registeredText(second.sections, "tool:read")).toBe("FALLBACK OVERRIDE");
    disposeSecond();

    // Seeded once: re-materializing never clobbers the user-edited file.
    await ensurePresetGuidance(home);
    expect(await readFile(join(home, FALLBACK_PRESET_ID, "read.md"), "utf-8")).toBe(
      "FALLBACK OVERRIDE",
    );
    expect(warnings).toEqual([]);
  });

  it("keeps the composed preset in front of the fallback directory", async () => {
    const dshHome = await tempDir("dsh-home-");
    process.env.DSH_HOME = dshHome;
    const home = guidanceHomeDir();
    await ensurePresetGuidance(home);
    await saveOverride(join(home, "standard", "read.md"), "COMPOSED OVERRIDE");
    await saveOverride(join(home, FALLBACK_PRESET_ID, "read.md"), "FALLBACK OVERRIDE");

    const warnings: string[] = [];
    const agent = fakeAgent({ withOrder: false });
    const dispose = registerGuidanceSections(
      fakeRoot({ presetId: "standard", warnings }),
      agent.ctx,
    );
    expect(registeredText(agent.sections, "tool:read")).toBe("COMPOSED OVERRIDE");
    expect(warnings).toEqual([]);
    dispose();
  });

  it("re-resolves an edited override on the next assembly instead of freezing the installed text", async () => {
    const dshHome = await tempDir("dsh-home-");
    process.env.DSH_HOME = dshHome;
    const home = guidanceHomeDir();
    // WHY: an unknown preset directory is never materialized (`ensurePresetGuidance` does not
    // WHY: fabricate custom preset files), so this test owns the file and no seeding pass races it.
    await mkdir(join(home, "custom-preset"), { recursive: true });
    const warnings: string[] = [];
    const agent = fakeAgent({ withOrder: false });
    const dispose = registerGuidanceSections(
      fakeRoot({ presetId: "custom-preset", warnings }),
      agent.ctx,
    );

    expect(registeredText(agent.sections, "tool:read")).toBe(renderSectionDefault("tool:read"));

    // WHY: registration happens once per agent, so the edits below can only reach the model through
    // WHY: the provider being called again — the very call the harness makes for the next step.
    await saveOverride(join(home, "custom-preset", "read.md"), "EDITED WHILE RUNNING");
    expect(registeredText(agent.sections, "tool:read")).toBe("EDITED WHILE RUNNING");

    await saveOverride(join(home, "custom-preset", "read.md"), "EDITED AGAIN, LONGER");
    expect(registeredText(agent.sections, "tool:read")).toBe("EDITED AGAIN, LONGER");
    expect(warnings).toEqual([]);
    dispose();
  });

  it("falls back to the compiled default when an override disappears mid-session", async () => {
    const dshHome = await tempDir("dsh-home-");
    process.env.DSH_HOME = dshHome;
    const home = guidanceHomeDir();
    await mkdir(join(home, "custom-preset"), { recursive: true });
    await saveOverride(join(home, "custom-preset", "read.md"), "TRANSIENT OVERRIDE");
    const agent = fakeAgent({ withOrder: false });
    const dispose = registerGuidanceSections(
      fakeRoot({ presetId: "custom-preset", warnings: [] }),
      agent.ctx,
    );

    expect(registeredText(agent.sections, "tool:read")).toBe("TRANSIENT OVERRIDE");

    await rm(join(home, "custom-preset", "read.md"));
    expect(registeredText(agent.sections, "tool:read")).toBe(renderSectionDefault("tool:read"));
    dispose();
  });

  it("keeps the compiled default and warns once when an override turns malformed mid-session", async () => {
    const dshHome = await tempDir("dsh-home-");
    process.env.DSH_HOME = dshHome;
    const home = guidanceHomeDir();
    await ensurePresetGuidance(home);
    const warnings: string[] = [];
    const agent = fakeAgent({ withOrder: false });
    const dispose = registerGuidanceSections(
      fakeRoot({ presetId: "standard", warnings }),
      agent.ctx,
    );

    await saveOverride(join(home, "standard", "read.md"), "---\norder: nope\n---\n\nbody");
    const malformed = (): number =>
      warnings.filter((warning) => warning.includes("malformed guidance override")).length;
    expect(registeredText(agent.sections, "tool:read")).toBe(renderSectionDefault("tool:read"));
    expect(malformed()).toBe(1);
    // WHY: one warning per broken file, however many times a prompt assembly re-resolves it.
    expect(registeredText(agent.sections, "tool:read")).toBe(renderSectionDefault("tool:read"));
    expect(malformed()).toBe(1);
    dispose();
  });

  it("keeps the compiled default when an override cannot be read at all", async () => {
    const dshHome = await tempDir("dsh-home-");
    process.env.DSH_HOME = dshHome;
    const home = guidanceHomeDir();
    await ensurePresetGuidance(home);
    const warnings: string[] = [];
    const agent = fakeAgent({ withOrder: false });
    const dispose = registerGuidanceSections(
      fakeRoot({ presetId: "standard", warnings }),
      agent.ctx,
    );

    // WHY: a directory where the file belongs is the deterministic unreadable case — the stat
    // WHY: succeeds, the read throws, and the provider must fail open onto the compiled default.
    // WHY: registration kicks off an async materialization pass, so retry the rm+mkdir swap when
    // WHY: that pass recreates the file between the two calls.
    const unreadable = join(home, "standard", "read.md");
    for (let attempt = 0; ; attempt += 1) {
      await rm(unreadable, { recursive: true, force: true });
      try {
        await mkdir(unreadable, { recursive: true });
        break;
      } catch (error) {
        if (attempt >= 9) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    expect(registeredText(agent.sections, "tool:read")).toBe(renderSectionDefault("tool:read"));
    expect(warnings.some((warning) => warning.includes("could not be re-read"))).toBe(true);
    dispose();
  });
});
