/**
 * Hide the native editor tools unconditionally while this bundle is installed.
 * The `applyPatch`/`edit` switches only decide which replacement definitions this
 * bundle registers, never the native hide state; the host's built-in `write`
 * stays visible for whole-file rewrites.
 *
 * DSH owns tool declarations in the tool registry, not in the
 * `system-prompt/assemble` waterfall: the waterfall receives sections, contexts
 * and variables only. The authoritative schema filter is therefore the
 * per-agent registry restriction (`tools.restrict({ deny })`), which removes a
 * global tool from both the native schema list and the PTC `tools:sdk` section
 * because both are rendered from `ctx.tools.getAll(scope)`.
 *
 * Three seams still back that up, because a restriction only governs the
 * registry view and a stale session or a hand-rolled section could carry a
 * residual binding:
 *
 * 1. `tools.restrict({ deny })` drops the hidden schemas for this agent;
 * 2. `system-prompt/assemble` empties the guidance section of a tool this
 *    bundle does not provide, and deletes the hidden tools' member blocks from
 *    any rendered PTC `tools:sdk` section;
 * 3. `tools.guard` is the monotonic execution backstop for a stale schema or
 *    any residual binding.
 *
 * This bundle's own tool names are never removed from the visible set: the
 * scope-local registration survives a same-name deny on the inherited native
 * definition, so the model still sees exactly the replacement it registered.
 *
 * @module dsh-hashline-edit/hide
 */
/**
 * Native editor tools this bundle hides in the `anchored` output format. Their
 * visibility never follows the plugin's own `applyPatch`/`edit` switches: those
 * switches only decide which replacement definitions this bundle registers.
 * The `native` output format passes `hideNativeEditors: false`, so only the native
 * `grep` is hidden there when the `rg` tool replaces it. The host's built-in
 * `write` stays visible for whole-file rewrites.
 */
const NATIVE_EDITORS: readonly string[] = ["apply_patch", "edit", "str_replace_editor"];

/** The hide-layer configuration after the plugin-level defaults are applied. */
export interface NativeHideConfig {
  /** The tool names this plugin registered; never part of the hidden set. */
  readonly toolNames: readonly string[];
  /** Extra global tool names to hide alongside the native set. */
  readonly hiddenToolNames?: readonly string[];
  /**
   * Whether the three native editor tools are hidden. Defaults to true; the `native`
   * output format passes false so the native editors stay visible and only the `rg`
   * lane's `grep` replacement is hidden.
   */
  readonly hideNativeEditors?: boolean;
  /**
   * The denial text for one hidden name when the default editor wording would be wrong.
   * The caller that configured the name is the only party that knows what replaces it;
   * this layer only knows the names. Returning `undefined` keeps the editor wording.
   */
  readonly denialText?: ((name: string) => string | undefined) | undefined;
  /** Guidance sections to empty because this plugin provides no such tool. */
  readonly guidanceToClear?: readonly string[];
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
 * The hidden tool names for one config snapshot: the three native editors
 * (unless the caller opts out with `hideNativeEditors: false`) plus the
 * configured extras (deduplicated, first occurrence wins). A name this plugin
 * registered itself is removed from the filtered view — its scoped registration
 * must survive — while the deny probe still masks the inherited native definition
 * of that same name.
 */
function hiddenNames(config: NativeHideConfig): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const editors = config.hideNativeEditors === false ? [] : NATIVE_EDITORS;
  for (const name of [...editors, ...sanitizeHiddenToolNames(config)]) {
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names.filter((name) => !config.toolNames.includes(name));
}

/** Model-facing denial for a residual call to a permanently hidden native editor. */
const NATIVE_EDITOR_DENIAL =
  "`apply_patch`, `edit` and `str_replace_editor` are disabled in this profile: precise and batch text changes go through this plugin's registered tools when enabled; the built-in `write` remains available for whole-file rewrites.";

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

/**
 * Install the hide layer for one agent. Only call this after at least one
 * mutation tool registered successfully.
 *
 * @param rootCtx - the plugin/root scope, used for warnings.
 * @param agentCtx - the agent scope whose tool view is restricted.
 * @param config - the resolved hide configuration.
 * @returns the exact disposer; disposing lifts the restriction and every listener.
 */
export function registerNativeToolHiding(
  rootCtx: Parameters<typeof warn>[0],
  agentCtx: unknown,
  config: NativeHideConfig,
): () => void {
  const agent = agentCtx as AgentHideContext;
  const tools = toolsOfContext(agent);
  const configured = hiddenNames(config);
  const hidden = new Set(configured);
  // WHY: 0.3.0's `restrict({ deny })` accepts names no source provides yet, so
  // WHY: deny the full configured set plus this plugin's own tool names: a native
  // WHY: tool of the same name (a preset `apply_patch`, the native `edit`) is
  // WHY: masked by that restriction while the plugin's own scoped registration is
  // WHY: exempt, so the model still sees exactly the plugin's tool.
  const denyNames = [...new Set([...configured, ...config.toolNames])];
  const disposers: Array<() => void> = [];

  if (denyNames.length > 0) {
    try {
      const dispose = tools?.restrict?.({ deny: denyNames });
      if (dispose !== undefined) disposers.push(dispose);
    } catch (error) {
      warn(
        rootCtx,
        `could not restrict native tools (${denyNames.length}): ${
          error instanceof Error ? error.message : String(error)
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
      ? (config.denialText?.(execution.name) ?? NATIVE_EDITOR_DENIAL)
      : undefined,
  );
  if (disposeGuard !== undefined) disposers.push(disposeGuard);

  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}
