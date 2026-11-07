/**
 * Per-preset hashline guidance sections for the dsh host layer.
 *
 * Three prompt sections are owned here — `tool:read`, `tool:apply_patch` and
 * `tool:undo_last_edit` — because the hashline tools shadow the preset's
 * built-ins and must bring their own brief. The compiled default text IS the
 * pi-side guidance (`prompts/read.md`, `prompts/undo-last-edit.md`, …) and the
 * v4 `prompts/apply-patch.md` loaded through
 * `src/prompts.ts`, so the dsh and pi hosts cannot drift about the tool
 * contract; a user override lives under the plugin home:
 *
 *     <DSH_HOME>/plugins/dsh-hashline-edit/guidance/<preset>/<section>.md
 *
 * An override file's body is the section text. A leading `---` fence may carry
 * `order: <integer>`; a malformed fence falls back to the compiled default and
 * is reported, a blank file means "use the default", and a missing preset
 * directory means the compiled defaults apply unchanged (no file is fabricated
 * for an unknown preset).
 *
 * WHY the resolver is synchronous while materialization is async: the host seam
 * `registerGuidanceSections` is synchronous (it runs inside the agent effect and
 * WHY the resolver is synchronous while materialization is async: the host seam
 * `registerGuidanceSections` is synchronous (it runs inside the agent effect and
 * returns the disposer), while seeding the home is a boot concern and stays
 * async. The REGISTRATION is synchronous; the TEXT is not frozen by it — each
 * section registers a provider that re-resolves its override on every prompt
 * assembly through an `(mtime, size)` cache, so an edit reaches the model on the
 * next step instead of the next session.
 *
 * @module dsh-hashline-edit/guidance
 */
import { readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";

import { loadGuide, loadP } from "../src/prompts.js";
import { errCode } from "../src/utils.js";

/** The plugin directory name under the dsh home; also the Cordis plugin name. */
const PLUGIN_NAME = "dsh-hashline-edit";

/** The parsed content of one override file. */
export interface ParsedSection {
  /** Front-matter `order`, when present and valid. */
  order?: number;
  /** The section text: the file body, or the whole file when no fence is present. */
  text: string;
  /** True when a leading `---` fence is present but does not parse. */
  malformed?: boolean;
  /** Human-readable parse reason, present only when `malformed` is true. */
  reason?: string;
}

function stripCR(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function startsWithFenceLine(content: string): boolean {
  return stripCR(content.split("\n")[0] ?? "") === "---";
}

/**
 * Parse an override file. Only a leading `---` fence whose lines are empty or
 * `order: <integer>` is accepted; anything else is pure prose (the whole file
 * as text). A leading `---` that does not parse (no closing fence, unknown
 * key, non-integer value) is malformed and must resolve to the compiled default.
 */
export function parseSectionFile(content: string): ParsedSection {
  const lines = content.split("\n");
  if (stripCR(lines[0] ?? "") !== "---") return { text: content };
  const close = lines.findIndex((line, index) => index > 0 && stripCR(line) === "---");
  if (close < 0) return { text: content, malformed: true, reason: "missing closing fence" };
  let order: number | undefined;
  for (let index = 1; index < close; index += 1) {
    const line = stripCR(lines[index] ?? "");
    if (line.trim() === "") continue;
    const key = line.split(":")[0]?.trim() ?? "";
    const match = /^order:\s*(-?\d+)\s*$/.exec(line);
    if (match === null) {
      const value = line.slice(line.indexOf(":") + 1).trim();
      return key === "order"
        ? { text: content, malformed: true, reason: `non-integer order '${value}'` }
        : { text: content, malformed: true, reason: `unknown key '${key}'` };
    }
    order = Number.parseInt(match[1] ?? "0", 10);
  }
  // WHY: drop the blank line a seeded file carries after the closing fence, so both spellings parse alike.
  const body = lines.slice(close + 1);
  let bodyStart = 0;
  while (bodyStart < body.length && (body[bodyStart] ?? "").trim() === "") bodyStart += 1;
  return order === undefined
    ? { text: body.slice(bodyStart).join("\n") }
    : { order, text: body.slice(bodyStart).join("\n") };
}

/**
 * True when an override file is blank: whitespace-only body and no front-matter
 * fence. This is the "I want the default" spelling, so a boot-time heal
 * re-seeds such a file; a valid fence (even keyless) is a deliberate blank and
 * is left alone, as is a malformed file whose body may be salvageable.
 */
export function isBlankOverride(content: string): boolean {
  const parsed = parseSectionFile(content);
  return (
    parsed.malformed !== true &&
    parsed.order === undefined &&
    parsed.text.trim() === "" &&
    !startsWithFenceLine(content)
  );
}

/** One overridable tool section. */
export interface GuidanceSection {
  /** Registry section name, e.g. `tool:apply_patch`. */
  readonly name: string;
  /** Override file name inside a preset directory, e.g. `apply-patch.md`. */
  readonly file: string;
  /** Order used when the harness registry names no slot for this section. */
  readonly defaultOrder: number;
  /** The `systemPrompt.getSectionOrder` slot this section shadows, when one exists. */
  readonly orderName?: "TOOL_READ" | "TOOL_EDIT" | "TOOL_APPLY_PATCH";
  /** The compiled default text. */
  renderDefault(): string;
}

/**
 * Render one tool's guidance as its intro line, a blank line, then bullets —
 * the same shape the pi host renders, so an override and the default read
 * identically.
 */
function guidanceText(intro: string, lines: readonly string[]): string {
  const bullets = lines.map((line) => `- ${line}`).join("\n");
  return `${intro}\n\n${bullets}`;
}

/**
 * The three sections, in default-order sequence. Read and undo reuse the pi
 * host's prompt sources; apply_patch owns the v4 mutation guidance.
 */
export const GUIDANCE_SECTIONS: readonly GuidanceSection[] = [
  {
    name: "tool:read",
    file: "read.md",
    defaultOrder: 1100,
    orderName: "TOOL_READ",
    renderDefault: () =>
      guidanceText(loadP("../prompts/read.md"), loadGuide("../prompts/read-guidelines.md")),
  },
  {
    name: "tool:apply_patch",
    file: "apply-patch.md",
    defaultOrder: 1350,
    orderName: "TOOL_APPLY_PATCH",
    // WHY: the description and bullets are the compiled prompt sources, so the section can never disagree with the tool schema description.
    renderDefault: () =>
      guidanceText(
        loadP("../prompts/apply-patch.md"),
        loadGuide("../prompts/apply-patch-guidelines.md"),
      ),
  },
  {
    name: "tool:undo_last_edit",
    file: "undo_last_edit.md",
    // WHY: this section sits immediately after the apply_patch slot it annotates; there is no TOOL_UNDO slot.
    defaultOrder: 1360,
    renderDefault: () =>
      guidanceText(
        loadP("../prompts/undo-last-edit.md"),
        loadGuide("../prompts/undo-last-edit-guidelines.md"),
      ),
  },
];

const SECTION_BY_NAME = new Map(GUIDANCE_SECTIONS.map((section) => [section.name, section]));

/** Render the compiled default text for one section. */
export function renderSectionDefault(name: string): string {
  const section = SECTION_BY_NAME.get(name);
  if (section === undefined) throw new Error(`unknown guidance section: ${name}`);
  return section.renderDefault();
}

/** One resolved section, ready for the systemPrompt registry. */
export interface SectionOverride {
  readonly name: string;
  readonly order: number;
  readonly text: string;
  /** Set when the override file was malformed and the compiled default was used. */
  readonly malformed?: { readonly file: string; readonly reason: string };
}

/** Options for resolving one section's guidance. */
export interface ResolveGuidanceOptions {
  /** Agent preset id, or undefined to skip the preset layer. */
  presetId?: string;
  /** Plugin guidance home (`<DSH_HOME>/plugins/dsh-hashline-edit/guidance`). */
  homeDir: string;
  /** Live harness slot for a section, when the registry exposes one. */
  defaultOrder?: (section: GuidanceSection) => number;
}

/** The resolved text and order for one section. */
export interface GuidanceResolution {
  readonly order: number;
  readonly text: string;
  /** Set when the override file was malformed and the compiled default was used. */
  readonly malformed?: { readonly file: string; readonly reason: string };
}

/**
 * One override file's cached read: the `(mtime, size)` identity of the bytes that produced
 * `content`, so a later caller re-reads only when the file actually changed.
 */
interface OverrideCacheEntry {
  readonly key: string;
  readonly content: string | undefined;
}

/**
 * WHY a module-level cache: the provider below runs on every prompt assembly, and the steady state
 * must be one `stat` per section rather than one read. Keyed by path, so a preset the composition
 * stops naming simply stops being asked for.
 */
const overrideCache = new Map<string, OverrideCacheEntry>();

/** The `(mtime, size)` identity of one override file, or `missing` when it is not there yet. */
function overrideKey(path: string): string {
  try {
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch (error) {
    if (errCode(error) === "ENOENT") return "missing";
    throw error;
  }
}

/**
 * Read one override file through the mtime cache: unchanged bytes come from memory, changed bytes
 * are re-read on the spot, and a file that appears (or disappears) changes the key by itself — so a
 * user edit is visible to the very next prompt assembly while an untouched file costs one `stat`.
 * @param path - the override file's absolute path.
 * @returns the file's UTF-8 text, or `undefined` when it does not exist.
 */
function readOverride(path: string): string | undefined {
  const key = overrideKey(path);
  const cached = overrideCache.get(path);
  if (cached !== undefined && cached.key === key) return cached.content;
  const content = key === "missing" ? undefined : readFileSync(path, "utf-8");
  overrideCache.set(path, { key, content });
  return content;
}

/**
 * Resolve one section: the preset override file wins when it exists; a blank
 * file advances to the compiled default; a malformed file resolves to the
 * compiled default and reports itself; any other read error propagates.
 */
export function resolveSection(name: string, options: ResolveGuidanceOptions): GuidanceResolution {
  const section = SECTION_BY_NAME.get(name);
  if (section === undefined) throw new Error(`unknown guidance section: ${name}`);
  const defaultOrder = options.defaultOrder?.(section) ?? section.defaultOrder;
  if (options.presetId === undefined) {
    return { order: defaultOrder, text: section.renderDefault() };
  }
  const path = join(options.homeDir, options.presetId, section.file);
  const content = readOverride(path);
  if (content === undefined) return { order: defaultOrder, text: section.renderDefault() };
  const parsed = parseSectionFile(content);
  if (parsed.malformed === true) {
    // WHY: a broken override must never reach the model; resolve to the compiled default and report the file and parse reason to the caller (which warns).
    return {
      order: defaultOrder,
      text: section.renderDefault(),
      malformed: { file: path, reason: parsed.reason ?? "malformed override" },
    };
  }
  if (isBlankOverride(content)) {
    return { order: defaultOrder, text: section.renderDefault() };
  }
  return { order: parsed.order ?? defaultOrder, text: parsed.text };
}

/** Resolve all three sections for a preset (`undefined` = the compiled defaults). */
export function composeSections(
  presetId: string | undefined,
  homeDir: string,
  defaultOrder?: (section: GuidanceSection) => number,
): SectionOverride[] {
  return GUIDANCE_SECTIONS.map((section) => {
    const resolved = resolveSection(section.name, {
      ...(presetId === undefined ? {} : { presetId }),
      homeDir,
      ...(defaultOrder === undefined ? {} : { defaultOrder }),
    });
    return {
      name: section.name,
      order: resolved.order,
      text: resolved.text,
      ...(resolved.malformed === undefined ? {} : { malformed: resolved.malformed }),
    };
  });
}

/**
 * The stable preset id used when the composition exposes no `agentPresets`
 * service (or resolves no preset): the override surface must still exist for a
 * deployment that shadows the tools without the preset machinery. It never
 * collides with a harness preset name, so a deployment that later mounts
 * `agentPresets` keeps its own directories untouched.
 */
export const FALLBACK_PRESET_ID = "default";

/** The presets shipped by the dsh harness, each seeded with editable guidance. */
export const DEFAULT_PRESETS: readonly string[] = ["standard", "ptc", "minimal", "cordis"];

/** Every preset directory the boot materializer seeds: the harness presets plus the fallback. */
const SEEDED_PRESETS: readonly string[] = [...DEFAULT_PRESETS, FALLBACK_PRESET_ID];
const GUIDANCE_HOME_README = `# dsh-hashline-edit guidance

Each agent preset has its own guidance directory here: \`<preset>/<section>.md\`.
On first boot the plugin seeds the shipped presets (\`standard\`, \`ptc\`,
\`minimal\`, \`cordis\`) with the compiled defaults. Files you edit are never
overwritten; a file left untouched at the shipped default is refreshed when the
plugin is upgraded, and a blank file falls back to that default. Every preset the
deployment declares is seeded automatically, including ones added after first boot.

Each file is one tool section:

- \`read.md\` -> \`tool:read\`
- \`apply-patch.md\` -> \`tool:apply_patch\`
- \`undo_last_edit.md\` -> \`tool:undo_last_edit\`

## Customize

Edit the \`<section>.md\` file for the preset and section you want to change —
the file body IS the text the model reads for that section. Files are read once
per agent when it is created (\`agent/created\`), so edits apply to new sessions.

An optional YAML front-matter fence places the section at a custom position in
the assembled system prompt:

    ---
    order: 1100
    ---

    <section text>

A file without front-matter keeps the default order. A malformed fence (a
missing closing \`---\`, a non-integer \`order\`, an unknown key) falls back to the
compiled default instead of reaching the model.

## Fallback

A preset with no directory here, or a missing section file, falls back to the
compiled defaults in the plugin bundle. To customize a preset that has no
seeded directory, copy a seeded one to its name. A deployment without an
agent-presets service resolves the stable \`default\` preset directory, which is
seeded here like the shipped presets.
`;

const GUIDANCE_HOME_README_ZH = `# dsh-hashline-edit 指引

每个 agent preset 在这里都有自己的指引目录：\`<preset>/<section>.md\`。首次启动时
插件会为随附的 preset（\`standard\`、\`ptc\`、\`minimal\`、\`cordis\`）写入编译内置的
默认内容。你编辑过的文件绝不被覆盖；仍保持随附默认内容的文件会在插件升级时刷新，
空白文件则回退到默认内容。之后新增的预设会在下次加载时自动种子。

每个文件对应一个工具片段：

- \`read.md\` -> \`tool:read\`
- \`apply-patch.md\` -> \`tool:apply_patch\`
- \`undo_last_edit.md\` -> \`tool:undo_last_edit\`

## 自定义

编辑你想修改的 preset 与片段的 \`<section>.md\` 文件即可——文件正文就是该片段呈
现给模型的文本。文件在 agent 创建时（\`agent/created\`）读取一次，因此修改只影响新会话。

可以用可选的 YAML front-matter 栅栏把片段放到组装后系统提示中的自定义位置：

    ---
    order: 1100
    ---

    <片段文本>

没有 front-matter 的文件保持默认顺序。格式错误的栅栏（缺少收尾 \`---\`、非整数
\`order\`、未知键）会回退到编译内置默认值，而不会直接呈现给模型。

## 回退

这里没有对应目录的 preset、或缺失某个片段文件时，会回退到插件包内的编译内置默认
值。要自定义没有种子目录的 preset，把一个种子目录复制成它的名字即可。没有
agent-presets 服务的部署会解析稳定的 \`default\` preset 目录，它也会像随附 preset
一样在这里初始化。
`;

/** The content a seeded override file carries, rendered from the compiled defaults. */
function seededContent(section: GuidanceSection): string {
  return `---\norder: ${section.defaultOrder}\n---\n\n${section.renderDefault()}`;
}

/**
 * File under the guidance home recording the hash of each seeded default, so an
 * upgrade can refresh a pristine seed while never touching a user's edit.
 */
const SEED_STATE_FILE = ".seeded.json";

/** Map of `<preset>/<file>` to the sha256 of the default content last written. */
type SeedState = Map<string, string>;

/** SHA-256 hex of one string, the identity a seed is tracked and compared by. */
function seedHash(value: string): string {
  return createHash("sha256").update(value, "utf-8").digest("hex");
}

/** Read the seed ledger; a missing or malformed ledger starts empty (never fails boot). */
async function readSeedState(homeDir: string): Promise<SeedState> {
  const state: SeedState = new Map();
  try {
    const parsed = JSON.parse(await readFile(join(homeDir, SEED_STATE_FILE), "utf-8")) as {
      files?: Record<string, unknown>;
    };
    const files = parsed?.files;
    if (files !== null && typeof files === "object") {
      for (const [key, value] of Object.entries(files)) {
        if (typeof value === "string") state.set(key, value);
      }
    }
  } catch {
    // WHY: an absent or corrupt ledger only means "no baseline yet"; it must
    // WHY: never block seeding or boot.
  }
  return state;
}

/** Merge this run's ledger into the on-disk one so concurrent profiles do not clobber each other. */
async function writeSeedState(homeDir: string, state: SeedState): Promise<void> {
  const merged: Record<string, string> = {};
  try {
    const parsed = JSON.parse(await readFile(join(homeDir, SEED_STATE_FILE), "utf-8")) as {
      files?: Record<string, string>;
    };
    const files = parsed?.files;
    if (files !== null && typeof files === "object") {
      for (const [key, value] of Object.entries(files)) {
        if (typeof value === "string") merged[key] = value;
      }
    }
  } catch {
    // WHY: no prior ledger is the normal first run.
  }
  for (const [key, value] of state) merged[key] = value;
  await writeFile(
    join(homeDir, SEED_STATE_FILE),
    `${JSON.stringify({ version: 1, files: merged }, null, 2)}\n`,
    { encoding: "utf-8" },
  );
}

/**
 * Bring one override file in line with the current compiled default without ever
 * discarding a user's edit: a missing file is seeded; a blank file falls back to
 * the default; a file byte-identical to what this plugin last seeded is a
 * pristine seed and is refreshed on upgrade; anything else is the user's own and
 * is left untouched.
 */
async function reconcileOverride(
  path: string,
  section: GuidanceSection,
  state: SeedState,
  key: string,
): Promise<void> {
  const desired = seededContent(section);
  const desiredHash = seedHash(desired);
  let content: string | undefined;
  try {
    content = await readFile(path, "utf-8");
  } catch (error) {
    if (errCode(error) !== "ENOENT") throw error;
    await writeFile(path, desired, { encoding: "utf-8", flag: "wx" }).catch(
      (writeError: unknown) => {
        // WHY: a concurrent first run landed first; never clobber it.
        if (errCode(writeError) === "EEXIST") return;
        throw writeError;
      },
    );
    state.set(key, desiredHash);
    return;
  }
  const contentHash = seedHash(content);
  if (contentHash === desiredHash) {
    state.set(key, desiredHash);
    return;
  }
  if (isBlankOverride(content)) {
    await writeFile(path, desired, { encoding: "utf-8" });
    state.set(key, desiredHash);
    return;
  }
  const seededHash = state.get(key);
  if (seededHash !== undefined && contentHash === seededHash) {
    // WHY: unchanged since this plugin last seeded it ⇒ upgrade refresh. The
    // WHY: recorded hash is the only trustworthy "old default" to compare with,
    // WHY: so a file without a ledger entry is never mistaken for a seed.
    await writeFile(path, desired, { encoding: "utf-8" });
    state.set(key, desiredHash);
  }
}

/**
 * Materialize the per-preset guidance home: seed the shipped presets and the
 * `default` fallback, heal blank files in every existing preset directory, and
 * write the READMEs.
 * Idempotent and concurrency-safe (`wx`), so a user-edited file always wins.
 * Custom preset directories present on disk are healed like the shipped ones
 * but never fabricated.
 */
export async function ensurePresetGuidance(
  homeDir: string,
  discoverPresets?: () => Promise<readonly string[]>,
): Promise<void> {
  await mkdir(homeDir, { recursive: true });
  const seedState = await readSeedState(homeDir);
  // WHY: seed the shipped presets plus every preset the deployment declares, so a
  // WHY: preset added after first boot gets its own editable directory instead of
  // WHY: only the invisible compiled fallback.
  const seededPresets = new Set(SEEDED_PRESETS);
  if (discoverPresets !== undefined) {
    for (const id of await discoverPresets()) seededPresets.add(id);
  }
  await Promise.all(
    Array.from(seededPresets).map(async (preset) => {
      const directory = join(homeDir, preset);
      await mkdir(directory, { recursive: true });
      await Promise.all(
        GUIDANCE_SECTIONS.map((section) =>
          reconcileOverride(
            join(directory, section.file),
            section,
            seedState,
            `${preset}/${section.file}`,
          ),
        ),
      );
    }),
  );

  const entries = await readdir(homeDir, { withFileTypes: true });
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && !seededPresets.has(entry.name))
      .map(async (entry) => {
        const directory = join(homeDir, entry.name);
        const existing = new Set(await readdir(directory));
        await Promise.all(
          GUIDANCE_SECTIONS.filter((section) => existing.has(section.file)).map((section) =>
            reconcileOverride(
              join(directory, section.file),
              section,
              seedState,
              `${entry.name}/${section.file}`,
            ),
          ),
        );
      }),
  );

  await writeSeedState(homeDir, seedState);

  const homeFiles = new Set(await readdir(homeDir));
  const readmes: ReadonlyArray<readonly [string, string]> = [
    ["README.md", GUIDANCE_HOME_README],
    ["README.zh.md", GUIDANCE_HOME_README_ZH],
  ];
  await Promise.all(
    readmes.map(async ([file, content]) => {
      if (homeFiles.has(file)) return;
      await writeFile(join(homeDir, file), content, { encoding: "utf-8", flag: "wx" }).catch(
        (error: unknown) => {
          if (errCode(error) === "EEXIST") return;
          throw error;
        },
      );
    }),
  );
}

/**
 * The slice of the `systemPrompt` service this module uses. Declared
 * structurally so a composition whose registry predates `getSectionOrder`
 * still typechecks and registers.
 */
interface SystemPromptRegistry {
  section(section: {
    readonly name: string;
    readonly order: number;
    readonly text: string | ((context: { readonly scope?: unknown }) => string);
  }): () => void;
  getSectionOrder?(name: string): number;
}

interface AgentPresetsService {
  composedPreset(agentCtx: Context): string | undefined;
}

/** The slice of the `agentPresets` registry that enumerates declared presets. */
interface PresetListerService {
  list(): Promise<ReadonlyArray<{ readonly id: string }>>;
}

/** Preset ids the deployment declares (best-effort; empty when the service is absent). */
async function readPresetIds(rootCtx: Context): Promise<readonly string[]> {
  const get = (rootCtx as unknown as { get?: (name: string) => unknown }).get;
  if (typeof get !== "function") return [];
  const service = get.call(rootCtx, "agentPresets") as Partial<PresetListerService> | undefined;
  if (service === undefined || typeof service.list !== "function") return [];
  try {
    const rows = await service.list();
    return rows
      .map((row) => row.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
  } catch {
    // WHY: preset discovery is best-effort; the shipped presets still seed regardless.
    return [];
  }
}

interface LoggerLike {
  warn(message: string): void;
}

/** The plugin guidance home: `<DSH_HOME>/plugins/dsh-hashline-edit/guidance`. */
export function guidanceHomeDir(env: Record<string, string | undefined> = process.env): string {
  return join(resolveDshHome(undefined, env), "plugins", PLUGIN_NAME, "guidance");
}

function registryFor(ctx: Context): SystemPromptRegistry | undefined {
  const candidate = (ctx as unknown as { systemPrompt?: Partial<SystemPromptRegistry> })
    .systemPrompt;
  if (candidate === undefined || typeof candidate.section !== "function") return undefined;
  return candidate as SystemPromptRegistry;
}

function presetIdFor(rootCtx: Context, agentCtx: Context): string | undefined {
  const get = (rootCtx as unknown as { get?: (name: string) => unknown }).get;
  if (typeof get !== "function") return undefined;
  const service = get.call(rootCtx, "agentPresets") as Partial<AgentPresetsService> | undefined;
  if (service === undefined || typeof service.composedPreset !== "function") return undefined;
  try {
    return service.composedPreset(agentCtx);
  } catch {
    // WHY: no preset resolved (or the service is not ready), so the compiled defaults apply.
    return undefined;
  }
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

function compiledSections(orderFor: (section: GuidanceSection) => number): SectionOverride[] {
  return GUIDANCE_SECTIONS.map((section) => ({
    name: section.name,
    order: orderFor(section),
    text: section.renderDefault(),
  }));
}

/**
 * Resolve one section's text for the NEXT prompt assembly.
 *
 * WHY the provider re-resolves rather than capturing the text once: the harness assembles a prompt
 * for each step of a session, and the override files are this plugin's user-editable surface — an
 * edit must reach the model on the next step, not only in a session created afterwards. The read
 * behind it is cached by `(mtime, size)`, so the steady state is one `stat` per section.
 *
 * Fail-open: a read failure keeps the compiled default and warns once per failing file, because a
 * broken override must never break a prompt.
 *
 * @param rootCtx - the scope the warning goes to.
 * @param section - the section being resolved.
 * @param presetId - the preset directory the override lives under.
 * @param homeDir - the plugin guidance home.
 * @param orderFor - the live harness slot order for this section.
 * @param warned - files already reported, so one broken override warns once.
 * @returns the text the model should see on this assembly.
 */
function resolveSectionText(
  rootCtx: Context,
  section: GuidanceSection,
  presetId: string,
  homeDir: string,
  orderFor: (section: GuidanceSection) => number,
  warned: Set<string>,
): string {
  try {
    const resolved = resolveSection(section.name, { presetId, homeDir, defaultOrder: orderFor });
    const malformed = resolved.malformed;
    if (malformed !== undefined && !warned.has(malformed.file)) {
      warned.add(malformed.file);
      warn(
        rootCtx,
        `ignoring malformed guidance override ${malformed.file}: ${malformed.reason}; using compiled default`,
      );
    }
    return resolved.text;
  } catch (error) {
    const file = join(homeDir, presetId, section.file);
    if (!warned.has(file)) {
      warned.add(file);
      warn(
        rootCtx,
        `guidance section ${section.name} could not be re-read; using compiled default: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return section.renderDefault();
  }
}

/**
 * Register the three hashline guidance sections on one agent's own scope layer,
 * shadowing the preset's built-in tool guidance. The seam is synchronous (it
 * returns the exact disposer for the agent effect): override files are read
 * synchronously at agent creation.
 *
 * Override materialization is kicked off here (idempotently, once per agent
 * install). A composition without an `agentPresets` service resolves the stable
 * `default` preset, so its override files still seed and resolve; a composed
 * preset keeps winning whenever the service names one. The compiled defaults
 * come from the shared prompt sources, so the plugin package must ship
 * `prompts/` for them to load.
 */
/** Which feature tools are enabled, so a disabled tool's guidance section is not registered. */
export interface GuidanceToggles {
  readonly read: boolean;
  readonly applyPatch: boolean;
  readonly undo: boolean;
}

/** Whether one section belongs to an enabled tool (all enabled when no toggles are passed). */
function sectionEnabled(name: string, toggles: GuidanceToggles | undefined): boolean {
  if (toggles === undefined) return true;
  if (name === "tool:read") return toggles.read;
  if (name === "tool:apply_patch") return toggles.applyPatch;
  if (name === "tool:undo_last_edit") return toggles.undo;
  return true;
}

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
  // WHY: the fallback id keeps the override surface alive — without agentPresets
  // WHY: it would disappear (fail-open, but no user-editable files); `default` is a
  // WHY: stable directory for those deployments and never shadows a composed preset.
  const presetId = presetIdFor(rootCtx, agentCtx) ?? FALLBACK_PRESET_ID;
  const homeDir = guidanceHomeDir();
  void ensurePresetGuidance(homeDir, () => readPresetIds(rootCtx)).catch((error: unknown) => {
    warn(
      rootCtx,
      `guidance materialization failed for ${homeDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  });

  let sections: SectionOverride[];
  try {
    sections = composeSections(presetId, homeDir, orderFor);
  } catch (error) {
    warn(
      rootCtx,
      `guidance resolution failed; using compiled defaults: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    sections = compiledSections(orderFor);
  }

  const disposers: Array<() => void> = [];
  // WHY: one warning per broken file, however many times a prompt assembly re-resolves it.
  const warned = new Set<string>();
  // WHY: index-paired rather than looked up by name — `composeSections` and `compiledSections`
  // WHY: both map `GUIDANCE_SECTIONS` in order, so position IS the definition's identity here —
  // WHY: and the provider needs the definition (its file and its compiled default), not the
  // WHY: resolved override, which is exactly what `sections` carries.
  for (let index = 0; index < sections.length; index++) {
    const section = sections[index]!;
    const definition = GUIDANCE_SECTIONS[index]!;
    if (!sectionEnabled(definition.name, enabled)) continue;
    if (section.malformed !== undefined) {
      warn(
        rootCtx,
        `ignoring malformed guidance override ${section.malformed.file}: ${section.malformed.reason}; using compiled default`,
      );
    }
    try {
      // WHY: the text provider is what makes an edited override file effective on the NEXT step:
      // WHY: a string captured here would keep this agent's prompt frozen until a new session.
      disposers.push(
        registry.section({
          name: section.name,
          order: section.order,
          text: () => resolveSectionText(rootCtx, definition, presetId, homeDir, orderFor, warned),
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
