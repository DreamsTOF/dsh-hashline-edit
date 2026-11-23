/**
 * Hashline guidance sections for the dsh host layer.
 *
 * Prompt sections are owned here — `tool:read`, `tool:rg`, `tool:codegraph`, `tool:diagnostics`,
 * `tool:write`, `tool:apply_patch` and `tool:edit` — because the hashline tools
 * must bring their own brief. The compiled default text IS the
 * pi-side guidance (`prompts/*.md`) loaded through `src/prompts.ts`, so the dsh
 * and pi hosts cannot drift about the tool contract.
 *
 * Injection is STATIC: each section registers its prompt text once, the
 * same way the agent-teams plugin registers its constant `systemPrompt` section.
 * There are no runtime user-override files and no per-step re-resolution — the
 * guidance a session sees is exactly what the installed package ships, so the
 * single control point is `prompts/*.md` + a rebuild/upgrade.
 *
 * @module dsh-hashline-edit/guidance
 */
import type { Context } from "@deepseek-ai/cordis";

import { loadGuide } from "../src/prompts.js";

/** One overridable tool section. */
export interface GuidanceSection {
  /** Registry section name, e.g. `tool:apply_patch`. */
  readonly name: string;
  /** Order used when the harness registry names no slot for this section. */
  readonly defaultOrder: number;
  /** The `systemPrompt.getSectionOrder` slot this section shadows, when one exists. */
  readonly orderName?: "TOOL_READ" | "TOOL_WRITE" | "TOOL_EDIT" | "TOOL_APPLY_PATCH" | "TOOL_GREP";
  /** The compiled default text. */
  renderDefault(): string;
}

/**
 * Render one tool's guidance as its `-` bullets. A non-empty `intro`, when a
 * caller supplies one, leads the bullets after a blank line; an empty intro
 * renders the bullets alone, with no leading blank line.
 */
function guidanceText(intro: string, lines: readonly string[]): string {
  const bullets = lines.map((line) => `- ${line}`).join("\n");
  return intro.trim() === "" ? bullets : `${intro}\n\n${bullets}`;
}

/** The seven sections, in default-order sequence. */
export const GUIDANCE_SECTIONS: readonly GuidanceSection[] = [
  {
    name: "tool:read",
    defaultOrder: 1100,
    orderName: "TOOL_READ",
    renderDefault: () => guidanceText("", loadGuide("../prompts/read-guidelines.md")),
  },
  {
    name: "tool:rg",
    // WHY: this tool replaces the native grep, so its brief belongs in that tool's prompt slot.
    defaultOrder: 1500,
    orderName: "TOOL_GREP",
    renderDefault: () => guidanceText("", loadGuide("../prompts/rg-guidelines.md")),
  },
  {
    name: "tool:codegraph",
    defaultOrder: 1200,
    renderDefault: () => guidanceText("", loadGuide("../prompts/codegraph-guidelines.md")),
  },
  {
    name: "tool:diagnostics",
    defaultOrder: 1250,
    renderDefault: () => guidanceText("", loadGuide("../prompts/diagnostics-guidelines.md")),
  },
  {
    name: "tool:write",
    defaultOrder: 1300,
    orderName: "TOOL_WRITE",
    renderDefault: () => guidanceText("", loadGuide("../prompts/write-guidelines.md")),
  },
  {
    name: "tool:apply_patch",
    defaultOrder: 1350,
    orderName: "TOOL_APPLY_PATCH",
    renderDefault: () => guidanceText("", loadGuide("../prompts/apply-patch-guidelines.md")),
  },
  {
    name: "tool:edit",
    defaultOrder: 1360,
    orderName: "TOOL_EDIT",
    renderDefault: () => guidanceText("", loadGuide("../prompts/edit-guidelines.md")),
  },
];

const SECTION_BY_NAME = new Map(GUIDANCE_SECTIONS.map((section) => [section.name, section]));

/** Render the compiled default text for one section. */
export function renderSectionDefault(name: string): string {
  const section = SECTION_BY_NAME.get(name);
  if (section === undefined) throw new Error(`unknown guidance section: ${name}`);
  return section.renderDefault();
}

/** The slice of the `systemPrompt` service this module uses. */
interface SystemPromptRegistry {
  section(section: {
    readonly name: string;
    readonly order: number;
    readonly text: string | ((context: { readonly scope?: unknown }) => string);
  }): () => void;
  getSectionOrder?(name: string): number;
}

interface LoggerLike {
  warn(message: string): void;
}

function registryFor(ctx: Context): SystemPromptRegistry | undefined {
  const candidate = (ctx as unknown as { systemPrompt?: Partial<SystemPromptRegistry> })
    .systemPrompt;
  if (candidate === undefined || typeof candidate.section !== "function") return undefined;
  return candidate as SystemPromptRegistry;
}

function warn(rootCtx: Context, message: string): void {
  const logger = (rootCtx as unknown as { logger?: Partial<LoggerLike> }).logger;
  if (typeof logger?.warn === "function") logger.warn(`dsh-hashline-edit: ${message}`);
}

function orderResolver(registry: SystemPromptRegistry): (section: GuidanceSection) => number {
  const getSectionOrder = registry.getSectionOrder;
  if (typeof getSectionOrder !== "function") return (section) => section.defaultOrder;
  return (section) => {
    if (section.orderName === undefined) return section.defaultOrder;
    try {
      const order = getSectionOrder.call(registry, section.orderName);
      return Number.isFinite(order) ? order : section.defaultOrder;
    } catch {
      // WHY: a registry that does not know the slot keeps the compiled default.
      return section.defaultOrder;
    }
  };
}

/** Which sections to register: all enabled when no toggles are passed. */
export interface GuidanceToggles {
  readonly read: boolean;
  readonly applyPatch: boolean;
  readonly edit: boolean;
  /** Whether the system-`rg` search tool registered; absent keeps its section dark. */
  readonly rg?: boolean;
  /** Whether the codegraph tool set registered; absent keeps its section dark. */
  readonly codegraph?: boolean;
  /** Whether the diagnostics tool registered; absent keeps its section dark. */
  readonly diagnostics?: boolean;
}

/** Whether one section belongs to an enabled tool. */
function sectionEnabled(name: string, toggles: GuidanceToggles | undefined): boolean {
  if (toggles === undefined) return true;
  if (name === "tool:read") return toggles.read;
  if (name === "tool:rg") return toggles.rg === true;
  if (name === "tool:write") return toggles.applyPatch || toggles.edit;
  if (name === "tool:apply_patch") return toggles.applyPatch;
  if (name === "tool:edit") return toggles.edit;
  if (name === "tool:codegraph") return toggles.codegraph === true;
  if (name === "tool:diagnostics") return toggles.diagnostics === true;
  return true;
}

/** Whether the agent's registry layer can see a tool; undefined when unreachable. */
function toolVisible(agentCtx: Context, name: string): boolean | undefined {
  const candidate = (agentCtx as { tools?: { get?: (tool: string) => unknown } }).tools;
  if (candidate === undefined || typeof candidate.get !== "function") return undefined;
  try {
    return candidate.get(name) !== undefined;
  } catch {
    // WHY: a proxy context without a readable registry keeps the compiled default.
    return undefined;
  }
}

/** One section's served text. The `tool:write` brief goes dark when `write` is hidden. */
function sectionText(section: GuidanceSection, agentCtx: Context): string {
  return section.name === "tool:write" && toolVisible(agentCtx, "write") === false
    ? ""
    : section.renderDefault();
}

/**
 * Register the enabled guidance sections with STATIC bundled text.
 *
 * WHY static: the guidance is part of the plugin bundle, injected once per agent
 * the same way the agent-teams plugin registers its constant `systemPrompt`
 * section. There is no override file to read and no per-step re-resolution, so the
 * text a session sees is exactly what the installed version ships.
 */
export function registerGuidanceSections(
  rootCtx: Context,
  agentCtx: Context,
  enabled?: GuidanceToggles,
): () => void {
  const registry = registryFor(agentCtx) ?? registryFor(rootCtx);
  if (registry === undefined) {
    warn(rootCtx, "systemPrompt registry unavailable; hashline guidance not registered");
    return () => {};
  }
  const orderFor = orderResolver(registry);
  const disposers: Array<() => void> = [];
  for (const section of GUIDANCE_SECTIONS) {
    if (!sectionEnabled(section.name, enabled)) continue;
    try {
      disposers.push(
        registry.section({
          name: section.name,
          order: orderFor(section),
          text: sectionText(section, agentCtx),
        }),
      );
    } catch (error) {
      warn(
        rootCtx,
        `failed to register guidance section ${section.name}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}
