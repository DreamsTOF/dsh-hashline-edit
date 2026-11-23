/**
 * Hide the native editor tools that this plugin's own replacement covers, so
 * precise and batch text changes go through this plugin's `apply_patch` and
 * `edit` tools; the host's built-in `write` stays visible for whole-file rewrites.
 *
 * The hidden set is derived from the tool names this plugin actually registered,
 * the same-name deny probe) and `str_replace_editor`, and in an edit-only profile
 * (no plugin `apply_patch`) also the native `apply_patch`; registering
 * `apply_patch` hides only the native `apply_patch` (again by the same-name
 * probe). A native tool with no registered replacement stays visible.
 *
 * DSH 0.2.2-rc.1 owns tool declarations in the tool registry, not in the
 * `system-prompt/assemble` waterfall: the waterfall receives sections, contexts
 * and variables only. The authoritative schema filter is therefore the
 * per-agent registry restriction (`tools.restrict({ deny })`), which removes a
 * global tool from both the native schema list and the PTC `tools:sdk` section
 * because both are rendered from `tools.definitions(scope, toolSet)`.
 *
 * Three seams still back that up, because a restriction only governs the
 * registry view and a stale session or a hand-rolled section could carry a
 * residual binding:
 *
 * 1. `tools.restrict({ deny })` drops the hidden schemas for this agent;
 * 2. `system-prompt/assemble` empties the guidance section of a tool this
 *    plugin does not provide, and deletes the hidden tools' member blocks from
 *    any rendered PTC `tools:sdk` section;
 * 3. `tools.guard` is the monotonic execution backstop for a stale schema or
 *    any residual binding.
 *
 * This plugin's own tool names are never denied: a `tools.restrict` entry hides
 * the native tool of the same name (the plugin's scoped registration is exempt),
 * while the assembly transform and the guard keep using the names this plugin
 * does not provide. The native `apply_patch` name is denied in the inherited
 * layer too when it exists; the plugin's own registration shadows it otherwise.
 *
 * The layer is installed only when at least one mutation tool registered: hiding
 * the native editors without a replacement would leave the profile with no
 * precise-edit entry point.
 *
 * @module dsh-hashline-edit/hide
 */
/**
 * Native editor tools the plugin's own `edit` replaces. `edit` itself is masked by
 * the same-name deny probe, so only its sibling joins the derived hidden set; a
 * plugin that does not register `edit` never hides either of these.
 */
const EDIT_FAMILY_NATIVE: readonly string[] = ["edit", "str_replace_editor"];

/** A boolean config value, or a live getter (used when a host exposes volatile config). */
type BooleanSource = boolean | (() => boolean);

/** The hide-layer configuration after the plugin-level defaults are applied. */
export interface NativeHideConfig {
  /** The tool names this plugin registered; never part of the hidden set. */
  readonly toolNames: readonly string[];
  /** Hide `edit`/`str_replace_editor`; defaults to true. The host's `write` stays visible. */
  readonly hideNativeWriteTools?: BooleanSource;
  /** Extra global tool names to hide alongside the native set. */
  readonly hiddenToolNames?: readonly string[];
  /**
   * The denial text for one hidden name when the default editor wording would be wrong.
   * The caller that configured the name is the only party that knows what replaces it;
   * this layer only knows the names. Returning `undefined` keeps the editor wording.
   */
  readonly denialText?: ((name: string) => string | undefined) | undefined;
  /** Guidance sections to empty because this plugin provides no such tool. */
  readonly guidanceToClear?: readonly string[];
  /** The Agent scope key used for the agent-view probe; absent keeps the global probe. */
  readonly scope?: unknown;
}

/** Read a boolean source with a fallback (mirrors a `.volatile()` config field). */
function readBooleanSource(value: BooleanSource | undefined, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "function") {
    try {
      return Boolean(value());
    } catch {
      return fallback;
    }
  }
  return fallback;
}

/** True when the hide layer has anything to do for this config. */
function hideLayerEnabled(config: NativeHideConfig): boolean {
  return (
    readBooleanSource(config.hideNativeWriteTools, true) ||
    sanitizeHiddenToolNames(config).length > 0
  );
}

/** Keep only meaningful extra hidden names, deduplicated, never the plugin's own tool. */
function sanitizeHiddenToolNames(config: NativeHideConfig): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const name of config.hiddenToolNames ?? []) {
    if (typeof name !== "string" || name.trim() === "") continue;
    if (config.toolNames.includes(name) || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/**
 * The hidden tool names for one config snapshot: the native editor names the
 * plugin's registered `edit` replaces (only when `edit` registers), always plus
 * the configured extras (deduplicated, first occurrence wins). An edit-only
 * profile (`edit` without `apply_patch`) also hides the native `apply_patch`, so
 * turning this plugin's `apply_patch` off never re-exposes the host's. Names this
 * plugin registered are removed — the same-name deny probe masks those.
 */
function hiddenNames(config: NativeHideConfig): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  // WHY: `edit` registration hides the edit family (`edit` masks itself via the
  // WHY: same-name deny probe; `str_replace_editor` joins it). With no
  // WHY: `apply_patch` registered to shadow the native one, deny the native
  // WHY: `apply_patch` too, so an edit-only profile has no apply_patch surface.
  if (readBooleanSource(config.hideNativeWriteTools, true) && config.toolNames.includes("edit")) {
    for (const name of EDIT_FAMILY_NATIVE) {
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
  }
  if (
    readBooleanSource(config.hideNativeWriteTools, true) &&
    config.toolNames.includes("edit") &&
    !config.toolNames.includes("apply_patch") &&
    !seen.has("apply_patch")
  ) {
    seen.add("apply_patch");
    names.push("apply_patch");
  }
  for (const name of sanitizeHiddenToolNames(config)) {
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names.filter((name) => !config.toolNames.includes(name));
}

/**
 * Model-facing denial naming the replacement path for a residual call. It is a
 * tool error, not a prompt rewrite: the caller must be able to read why the
 * name it bound no longer resolves.
 */
function nativeEditorDenial(toolNames: readonly string[], name: string): string {
  const replacements = toolNames.map((tool) => `\`${tool}\``).join(" or ");
  return (
    `\`${name}\` is disabled in this profile: precise and batch text changes go through ${replacements} operations. ` +
    "Reading stays with `read`, `glob`, and `grep`; " +
    "the built-in `write` remains available for whole-file rewrites."
  );
}

/** Minimal prompt-assembly shape this module transforms. */
interface AssemblyLike {
  /** Pre-0.2.2 assemblies carried tool declarations through the waterfall; 0.2.2 does not. */
  tools?: { name: string }[];
  sections?: { name?: string; text?: string }[];
}

/**
 * One assembly's transform: filter a legacy tool list when present, retire the
 * One assembly's transform: filter a legacy tool list when present, retire a
 * guidance section this plugin provides no tool for, strip SDK member blocks.
 * not replace.
 * @param assembly - the assembled prompt.
 * @param hidden - the tool names to remove.
 */
function transformAssembly(
  assembly: AssemblyLike,
  hidden: ReadonlySet<string>,
  clear: ReadonlySet<string>,
): void {
  if (hidden.size === 0) return;
  if (Array.isArray(assembly.tools)) {
    assembly.tools = assembly.tools.filter((tool) => !hidden.has(tool.name));
  }
  if (Array.isArray(assembly.sections)) {
    assembly.sections = assembly.sections.map((section) => {
      if (clear.has(String(section.name))) return { ...section, text: "" };
      if (section?.name === "tools:sdk" && typeof section.text === "string") {
        return { ...section, text: stripSdkMembers(section.text, hidden) };
      }
      return section;
    });
  }
}

/** Net `{` minus `}` on one line. */
function braceDelta(line: string): number {
  let depth = 0;
  for (const character of line) {
    if (character === "{") depth += 1;
    else if (character === "}") depth -= 1;
  }
  return depth;
}

/**
 * Delete the hidden tools' member blocks from one rendered `tools:sdk` text.
 *
 * Structural, renderer-specific parsing — never a mention match:
 * - TypeScript: a member starts at `  name: type` (2-space indent) inside
 *   `ToolArgsMap`/`ToolOutputMap`, may open braces on the same line, and ends
 *   at the first line that closes every opened brace and ends with `;`. Its
 *   optional single-line JSDoc comment directly above goes with it.
 * - Python: a `Tools` protocol member starts at an indented `async def` line
 *   and spans until the next line at that member indent or shallower.
 * @param text - the rendered SDK section text.
 * @param hidden - the tool names to remove.
 * @returns the text with every hidden member block removed.
 */
export function stripSdkMembers(text: string, hidden: ReadonlySet<string>): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";

    // WHY: the TS renderer starts every member at exactly 2 spaces with `name: `.
    const tsMember = /^ {2}([A-Za-z_$][\w$]*|"[^"]+"):(?:\s|$)/u.exec(line);
    if (tsMember !== null && isHiddenKey(tsMember[1], hidden)) {
      // WHY: the renderer emits an optional single-line doc directly above the member.
      if (kept.length > 0 && /^ {2}\/\*\*.*\*\/$/u.test(kept[kept.length - 1] ?? "")) kept.pop();
      index = skipTsMember(lines, index);
      continue;
    }

    // WHY: the Python renderer starts protocol members at 4-space `async def name(`.
    const pyMember = /^ {4}async def ([A-Za-z_]\w*)\(/u.exec(line);
    if (pyMember !== null && hidden.has(pyMember[1] ?? "")) {
      index = skipPythonMember(lines, index);
      continue;
    }

    kept.push(line);
    index += 1;
  }
  return kept.join("\n");
}

/** Unquote a rendered TS key back to the tool name it encodes. */
function isHiddenKey(renderedKey: string | undefined, hidden: ReadonlySet<string>): boolean {
  if (renderedKey === undefined) return false;
  const key = renderedKey.startsWith('"') ? renderedKey.slice(1, -1) : renderedKey;
  return hidden.has(key);
}

/**
 * Consume one TypeScript member block starting at `start` (the `  name:` line)
 * through the line that returns its brace depth to zero ending in `;`.
 * @returns the index of the first line AFTER the block.
 */
function skipTsMember(lines: readonly string[], start: number): number {
  let depth = 0;
  let index = start;
  do {
    depth += braceDelta(lines[index] ?? "");
    const closed = depth <= 0;
    const terminated = /;\s*$/u.test(lines[index] ?? "");
    index += 1;
    if (closed && terminated) break;
  } while (index < lines.length);
  return index;
}

/**
 * Consume one Python protocol member starting at `start` (the `    async def`
 * line) through its docstring/`...` body — every deeper-indented line.
 * @returns the index of the first line AFTER the block.
 */
function skipPythonMember(lines: readonly string[], start: number): number {
  let index = start + 1;
  while (index < lines.length && /^ {8,}\S/u.test(lines[index] ?? "")) index += 1;
  return index;
}

/** Structural slice of the agent-scoped context this layer touches. */
interface AgentHideContext {
  tools?: {
    restrict?(filter: { deny: readonly string[] }): () => void;
    guard?(guard: (execution: { name: string }) => string | undefined): () => void;
    get?(toolName: string, scope?: unknown): unknown;
  };
  get?(name: string): unknown;
  on?(
    event: string,
    handler: (
      assembly: AssemblyLike,
      context: unknown,
      next: () => Promise<AssemblyLike>,
    ) => Promise<AssemblyLike>,
  ): () => void;
}

/** Resolve the standard scoped tools service, with a service-proxy fallback. */
function toolsOfContext(context: unknown): AgentHideContext["tools"] | undefined {
  const direct = (context as { tools?: AgentHideContext["tools"] } | undefined)?.tools;
  if (
    direct !== undefined &&
    (typeof direct.restrict === "function" ||
      typeof direct.guard === "function" ||
      typeof direct.get === "function")
  ) {
    return direct;
  }
  try {
    const viaGet = (context as { get?: (name: string) => unknown } | undefined)?.get?.("tools") as
      | AgentHideContext["tools"]
      | undefined;
    if (
      viaGet !== undefined &&
      (typeof viaGet.restrict === "function" ||
        typeof viaGet.guard === "function" ||
        typeof viaGet.get === "function")
    ) {
      return viaGet;
    }
  } catch {
    // WHY: without an injected service callers degrade to no restriction.
  }
  return undefined;
}

interface LoggerLike {
  warn?(message: string): void;
}

function warn(rootCtx: { logger?: LoggerLike }, message: string): void {
  try {
    rootCtx.logger?.warn?.(`dsh-hashline-edit: ${message}`);
  } catch {
    // WHY: diagnostics must never fail the install they describe.
  }
}

/** Whether the agent view (or the global view) currently exposes a name to deny. */
function toolExists(rootCtx: unknown, agentCtx: unknown, name: string, scope: unknown): boolean {
  const visible = (context: unknown): boolean => {
    try {
      const tools = toolsOfContext(context) as
        | { get?(toolName: string, scope?: unknown): unknown }
        | undefined;
      if (typeof tools?.get !== "function") return false;
      return (scope === undefined ? tools.get(name) : tools.get(name, scope)) !== undefined;
    } catch {
      return false;
    }
  };
  return visible(agentCtx) || visible(rootCtx);
}

/**
 * Install the hide layer for one agent. Only call this after at least one
 * mutation tool registered successfully.
 *
 * @param rootCtx - the plugin/root scope, used for the global-name probe and warnings.
 * @param agentCtx - the agent scope whose tool view is restricted.
 * @param config - the resolved hide configuration.
 * @returns the exact disposer; disposing lifts the restriction and every listener.
 */
export function registerNativeToolHiding(
  rootCtx: Parameters<typeof warn>[0],
  agentCtx: unknown,
  config: NativeHideConfig,
): () => void {
  if (!hideLayerEnabled(config)) return () => {};
  const agent = agentCtx as AgentHideContext;
  const tools = toolsOfContext(agent);
  const configured = hiddenNames(config);
  const hidden = new Set(configured);
  // WHY: 0.2.2's restrict() refuses unknown names, so name only what the
  // WHY: registry actually advertises; the assembly transform and guard use the
  // WHY: full configured set and stay correct on a legacy/minimal fake.
  const restrictable = new Set(
    configured.filter((name) => toolExists(rootCtx, agentCtx, name, config.scope)),
  );
  const disposers: Array<() => void> = [];

  if (restrictable.size > 0 || config.toolNames.length > 0) {
    // WHY: include this plugin's own tool names in the deny probe: a native
    // WHY: tool of the same name (a preset `apply_patch`, the native `edit`) is
    // WHY: masked by that restriction while the plugin's own scoped registration
    // WHY: is exempt, so the model still sees exactly the plugin's tool. When the
    // WHY: running profile mounts no such native tool, the probe is rejected as an
    // WHY: unknown name and the retry denies only the tools that exist.
    let restrictError: unknown;
    const attemptRestrict = (names: readonly string[]): (() => void) | undefined => {
      if (names.length === 0) return undefined;
      try {
        const dispose = tools?.restrict?.({ deny: [...names] });
        return dispose === undefined ? undefined : dispose;
      } catch (error) {
        restrictError = error;
        return undefined;
      }
    };
    const dispose =
      attemptRestrict([...restrictable, ...config.toolNames]) ?? attemptRestrict([...restrictable]);
    if (dispose !== undefined) disposers.push(dispose);
    else if (restrictable.size > 0) {
      warn(
        rootCtx,
        `could not restrict native tools (${restrictable.size}): ${
          restrictError instanceof Error ? restrictError.message : String(restrictError)
        }`,
      );
    }
  }

  const clearSections = new Set(config.guidanceToClear ?? []);
  const disposeAssemble = agent.on?.("system-prompt/assemble", async (assembly, _context, next) => {
    const result = await next();
    transformAssembly(result, hidden, clearSections);
    return result;
  });
  if (disposeAssemble !== undefined) disposers.push(disposeAssemble);

  const disposeGuard = tools?.guard?.((execution) =>
    hidden.has(execution.name)
      ? (config.denialText?.(execution.name) ??
        nativeEditorDenial(config.toolNames, execution.name))
      : undefined,
  );
  if (disposeGuard !== undefined) disposers.push(disposeGuard);

  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}
