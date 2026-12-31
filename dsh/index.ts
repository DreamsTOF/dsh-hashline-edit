/**
 * dsh-hashline-edit host plugin entry.
 *
 * On every `agent/created`, install the hashline tools on the AGENT's
 * own scope layer so they shadow the preset's built-in `read` for that
 * agent (nearest layer wins in dsh's tool registry) and unwind automatically
 * when the agent is disposed. In the default `anchored` output format the native
 * `apply_patch`, `edit` and `str_replace_editor` are hidden and this plugin's own
 * `read` / `apply_patch` / `edit` / `rg` tools replace them. The `native` output
 * format is a host pass-through for the file editors: none of `read` / `apply_patch` /
 * `edit` is registered, the native editors are not hidden, their guidance is not
 * injected and no write/shell hooks are installed. The `rg` tool is format-independent:
 * it registers in both formats whenever the `rg` switch is on and replaces the native
 * `grep` (which stays hidden) in both.
 *
 * `inject` deliberately lists only `tools` and `systemPrompt`: the read-path
 * `ctx.fs` bridge is optional and resolved with `ctx.get`, so a minimal
 * composition still loads with the local `node:fs` fallback. apply_patch and
 * edit stay local-only (the M5 bridge covers reads; M6 owns mutation).
 * @module dsh-hashline-edit
 */
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDependencies } from "./contracts.js";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
import Schema from "@deepseek-ai/schemastery";
import { createCoreReadIo, createCtxFsBridge, createLocalFileIO } from "./fs.js";
import { registerNativeToolHiding } from "./hide.js";
import { metricSinkFromEnv } from "./metrics/events.js";
import { registerToolObserver } from "./metrics/observer.js";
import { createToolMetrics, type ToolMetrics } from "./metrics/instrument.js";
import { registerGuidanceSections } from "./guidance.js";
import { FsSandboxController } from "./sandbox.js";
import { registerShellHook } from "./shell-hook.js";
import { buildApplyPatchTool } from "./tools/apply-patch.js";
import { buildReadTool, createDefaultReadSpanProvider } from "./tools/read.js";
import { buildEditTool } from "./tools/edit.js";
import { resolveRgInvocation } from "./rg/cli.js";
import { buildRgTool } from "./rg/tools.js";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { registerWriteHook } from "./write-hook.js";
import { mountCompactTools } from "./compact-tools.js";
import { bashProxyEnv, DEFAULT_BASH_PROXY, resolveBashProxy } from "./bash-proxy.js";
import {
  DEFAULT_OUTPUT_FORMAT,
  OUTPUT_FORMATS,
  outputFormatValue,
  type OutputFormat,
} from "./output-format.js";

/** Cordis plugin name used by loader diagnostics. */
export const name = "dsh-hashline-edit";

/**
 * Services this plugin's per-agent install touches directly. Optional host
 * services are resolved with `ctx.get` inside `dsh/sandbox.ts` instead.
 */
export const inject = ["agents", "tools", "systemPrompt"];

/**
 * The row's editable config schema. Exporting `Config` is what makes the host
 * expose `dsh-hashline-edit#dsh-hashline-edit` as a writable settings namespace,
 * so the Plugins-page card can render its live switches and write them back.
 */
export const Config = Schema.object({
  read: Schema.boolean().default(true).volatile(),
  applyPatch: Schema.boolean().default(true).volatile(),
  edit: Schema.boolean().default(false).volatile(),
  rg: Schema.boolean().default(true).volatile(),
  rgPath: Schema.string().default("").volatile(),
  writeAutoRead: Schema.boolean().default(false).volatile(),
  tools: Schema.boolean().default(true).volatile(),
  bashProxy: Schema.string().default(DEFAULT_BASH_PROXY).volatile(),
  msysAdapter: Schema.boolean().default(true).volatile(),
  outputFormat: Schema.union(OUTPUT_FORMATS).default(DEFAULT_OUTPUT_FORMAT).volatile(),
});

/** The plugin configuration the loader passes as the second `apply` argument. */
export interface PluginConfig {
  /**
   * Expose the hashline `read` tool, shadowing the host's native `read`.
   * Defaults to true; off leaves the native `read` in place.
   */
  read?: boolean;
  /**
   * Expose the hashline `apply_patch` tool. Defaults to true. Registering it
   * hides only the native `apply_patch` (by the same-name probe); the native
   * `edit`/`str_replace_editor` stay visible unless this plugin's `edit` is on.
   * With it off while `edit` is on, the hide layer also denies the native
   * `apply_patch`, so the edit-only profile has no apply_patch surface. The
   * host's `write` is never hidden.
   */
  applyPatch?: boolean;
  /**
   * Expose the hashline range `edit` tool: one file per call, N anchored range
   * items. Defaults to false. It shares the served anchors, the store and the
   * mutation queue with `apply_patch`; both may be on at once.
   */
  edit?: boolean;
  /**
   * Expose the `rg` tool: file-content search executed by the system `rg`, so the user's own
   * ripgrep, its version and its config are what runs. Defaults to true; while it is on the
   * native `grep` tool and its `tool:grep` brief are hidden in favour of this surface, and
   * its matches come back in the native grep's value shape so the read switch's grep view
   * still serves them as `HASH│content` rows.
   */
  rg?: boolean;
  /**
   * Executable used for `rg` calls. Empty uses the first `rg` on `PATH`; set it when
   * ripgrep lives outside `PATH` or a specific install must be pinned.
   */
  rgPath?: string;

  /**
   * Append the written file's anchored page to the built-in `write` result, so the next
   * `edit` needs no `read`. Defaults to **false**: the write returns the native one-line
   * success, and the whole-file page is never injected unasked. The served hash-echo
   * refusal guard runs either way.
   */
  writeAutoRead?: boolean;

  /**
   * Mount the vendored glob + msys_bash tools (and the shared program-output denoise)
   * so this plugin owns the toolset. Defaults to true; the mount needs a real host root
   * (an `inject`/`tools` service) and a Windows x64 platform with a vendored artefact.
   */
  tools?: boolean;

  /**
   * Proxy URL exported to every bundled `msys_bash` command (default
   * `http://127.0.0.1:7897`), so network tools work without the agent being told
   * about a proxy. Empty string leaves the inherited proxy environment untouched;
   * a non-http(s) value is ignored with a warning.
   */
  bashProxy?: string;

  /**
   * Enable the command adapter for `msys_bash`: timeout alias and workdir
   * normalization, command-aware POSIX-to-Windows path conversion for
   * Windows-native tools, UTF-8 environment pins, child PATH curation and shim
   * commands, raw-byte decoding (UTF-8/GBK/UTF-16) and model hints. Defaults to
   * true; off restores the legacy path handling and output collection.
   */
  msysAdapter?: boolean;

  /**
   * How the plugin mounts its anchor tools. `anchored` (default) owns the anchor file
   * surfaces: the hashline `read` shadows the host read, `apply_patch` / `edit` are
   * registered, the native editors are hidden, and `HASH│content` rows are served.
   * `native` hands the file editors back to the host: no `read` / `apply_patch` / `edit`
   * is registered, no native editor is hidden, no guidance for them is injected and no
   * write/shell hook is installed; the `read`, `applyPatch`, `edit` and `writeAutoRead`
   * switches are ignored. `rg` is independent of this key: it registers in both formats
   * when the `rg` switch is on and always replaces the native `grep`.
   */
  outputFormat?: OutputFormat;
}

/** The feature switches after the shipped defaults are applied. */
export interface ResolvedSwitches {
  readonly read: boolean;
  readonly applyPatch: boolean;
  readonly edit: boolean;
  readonly rg: boolean;
  readonly rgPath: string;
  readonly writeAutoRead: boolean;
  readonly tools: boolean;
  readonly bashProxy: string;
  readonly msysAdapter: boolean;
  readonly outputFormat: OutputFormat;
}

/** Read a boolean switch, unwrapping a host volatile reference when one is passed. */
function switchValue(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { get?: unknown }).get === "function"
  ) {
    try {
      const inner = (value as { get(): unknown }).get();
      return typeof inner === "boolean" ? inner : fallback;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

/** Read a string switch, unwrapping a host volatile reference when one is passed. */
function stringValue(value: unknown, fallback: string): string {
  if (typeof value === "string") return value;
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { get?: unknown }).get === "function"
  ) {
    try {
      const inner = (value as { get(): unknown }).get();
      return typeof inner === "string" ? inner : fallback;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

/** Resolve the plugin's switches with the shipped defaults: read, apply_patch and rg on; edit and the write auto-read off. */
export function resolveSwitches(config: PluginConfig = {}): ResolvedSwitches {
  const fields = config as Record<string, unknown>;
  return {
    read: switchValue(fields.read, true),
    applyPatch: switchValue(fields.applyPatch, true),
    edit: switchValue(fields.edit, false),
    rg: switchValue(fields.rg, true),
    rgPath: stringValue(fields.rgPath, ""),
    writeAutoRead: switchValue(fields.writeAutoRead, false),
    tools: switchValue(fields.tools, true),
    bashProxy: stringValue(fields.bashProxy, DEFAULT_BASH_PROXY),
    msysAdapter: switchValue(fields.msysAdapter, true),
    outputFormat: outputFormatValue(fields.outputFormat),
  };
}

/** The effective anchor surfaces: every anchored surface is off in the `native` format. */
function anchoredSurfaces(switches: ResolvedSwitches): {
  readonly read: boolean;
  readonly applyPatch: boolean;
  readonly edit: boolean;
} {
  const anchored = switches.outputFormat === "anchored";
  return {
    read: anchored && switches.read,
    applyPatch: anchored && switches.applyPatch,
    edit: anchored && switches.edit,
  };
}

/**
 * The effective guidance toggles. `rg` registers in both output formats; the read / write /
 * apply_patch / edit sections exist only in `anchored`, and `tool:rg` picks its native
 * brief from `outputFormat`.
 */
function guidanceToggles(
  switches: ResolvedSwitches,
  active: ReturnType<typeof anchoredSurfaces>,
): {
  readonly read: boolean;
  readonly applyPatch: boolean;
  readonly edit: boolean;
  readonly rg: boolean;
  readonly outputFormat: OutputFormat;
} {
  return {
    read: active.read,
    applyPatch: active.applyPatch,
    edit: active.edit,
    rg: switches.rg,
    outputFormat: switches.outputFormat,
  };
}

/** Resolve the standard scoped tools service, tolerating a service-proxy context. */
function toolsOfAgent(agent: Agent): { register(definition: unknown): () => void } | undefined {
  const direct = (agent.ctx as { tools?: { register?: unknown } }).tools;
  if (direct !== undefined && typeof direct.register === "function") {
    return direct as { register(definition: unknown): () => void };
  }
  try {
    const viaGet = (agent.ctx as { get?: (name: string) => unknown }).get?.("tools") as
      | { register?: unknown }
      | undefined;
    if (viaGet !== undefined && typeof viaGet.register === "function") {
      return viaGet as { register(definition: unknown): () => void };
    }
  } catch {
    // WHY: without an injected service the caller reports the missing registry.
  }
  return undefined;
}

/**
 * Install the hashline toolset for one agent inside its own effect, so the
 * registrations are disposed in reverse order when the agent scope unwinds.
 *
 * Exported separately from {@link apply} so the host test can drive one fake
 * agent directly and integration probes can reuse the exact install path.
 */
export function installAgentTools(
  rootCtx: Context,
  agent: Agent,
  metrics?: ToolMetrics,
  config: PluginConfig = {},
): () => void {
  const switches = resolveSwitches(config);
  const active = anchoredSurfaces(switches);
  const anchored = switches.outputFormat === "anchored";
  const toggles = guidanceToggles(switches, active);
  return agent.ctx.effect(() => {
    const agentTools = toolsOfAgent(agent);
    if (agentTools === undefined) {
      throw new Error("agent tools registry is unavailable; cannot register hashline tools");
    }
    const io = createLocalFileIO();
    const sandbox = new FsSandboxController(rootCtx);
    // WHY: read through ctx.fs when the deployment mounts it; the local FileIO
    // WHY: adapter is the fallback and apply_patch/undo remain local-only by design.
    // WHY: the same provider that carries the read port also carries the
    // WHY: observation channel — the host's read-before-write guard is filled
    // WHY: only by fs/observed, which a shadowed read never sent before.
    const fsService = rootCtx.get("fs") as FileSystem | undefined;
    const bridge =
      fsService === undefined
        ? undefined
        : createCtxFsBridge(agent.ctx, fsService, (message) => warnVia(rootCtx, message));
    const coreIo = bridge?.io ?? createCoreReadIo(io);
    const deps: ToolDependencies = {
      io,
      sandbox,
      coreIo,
      ...(bridge === undefined ? {} : { observations: bridge.observations }),
      ...(metrics === undefined ? {} : { metrics }),
    };
    const disposers: Array<() => void> = [];
    try {
      if (active.read) {
        // WHY: one read-expansion provider per agent install, so that agent's reads
        // WHY: share the provider's grammar handle cache and first-use fetch budget.
        const spanProvider = createDefaultReadSpanProvider(coreIo);
        disposers.push(agentTools.register(buildReadTool(deps, { spanProvider })));
      }
      const registered: string[] = [];
      if (active.applyPatch) {
        const applyPatch = registerMutationTool(rootCtx, agent, deps, (toolDeps) =>
          buildApplyPatchTool(toolDeps),
        );
        if (applyPatch !== null) {
          registered.push(applyPatch.name);
          disposers.push(applyPatch.dispose);
        }
      }
      if (active.edit) {
        const edit = registerMutationTool(rootCtx, agent, deps, (toolDeps) =>
          buildEditTool(toolDeps),
        );
        if (edit !== null) {
          registered.push(edit.name);
          disposers.push(edit.dispose);
        }
      }
      // WHY: `rg` replaces the host's `grep` in both output formats; only its own switch gates it.
      if (switches.rg) {
        // WHY: a machine without `rg` must not lose the schema (the call itself returns install
        // WHY: guidance), and the ripgrep location is resolved per call so a PATH or `rgPath`
        // WHY: change is seen without a re-registration.
        const rg = buildRgTool({
          resolveRg: () => resolveRgInvocation({ explicitPath: switches.rgPath }),
          outputFormat: switches.outputFormat,
        });
        const dispose = registerToolQuietly(rootCtx, agent, rg, "rg");
        if (dispose !== undefined) disposers.push(dispose);
      }
      // WHY: in `anchored` the hide layer masks the native editors and, when `rg` is on,
      // WHY: the native grep. In `native` the native editors stay visible (the host owns
      // WHY: read/edit/apply_patch), but an enabled `rg` still replaces the native grep, so
      // WHY: only the grep deny is installed there.
      if (anchored || switches.rg) {
        // WHY: the native editors are hidden only in anchored mode: the switches only choose
        // WHY: this bundle's own registrations. The rg lane additionally replaces the native
        // WHY: grep, which no same-name registration can shadow.
        disposers.push(
          registerNativeToolHiding(rootCtx, agent.ctx, {
            toolNames: registered,
            hideNativeEditors: anchored,
            // WHY: the `rg` lane replaces the native search tool under a different name, which
            // WHY: no same-name probe can mask.
            hiddenToolNames: switches.rg ? ["grep"] : [],
            // WHY: the native `grep` brief describes a tool this profile no longer has; the
            // WHY: replacement carries its own `tool:rg` brief.
            guidanceToClear: switches.rg ? ["tool:grep"] : [],
            ...(switches.rg
              ? {
                  denialText: (name: string) =>
                    name === "grep"
                      ? "`grep` is disabled in this profile: file-content search goes through the `rg` tool. Call `rg` — not a shell `grep` or `rg` command."
                      : undefined,
                }
              : {}),
          }),
        );
      }
      disposers.push(registerGuidanceSections(rootCtx, agent.ctx, toggles));
      // WHY: `write` stays visible, so its hook follows the anchor consumers, not
      // WHY: `read`: without it a served `HASH│` echo can be written back, and no
      // WHY: fresh anchors or post-write `fs/observed` follow a successful write.
      if (active.read || active.applyPatch || active.edit) {
        disposers.push(
          registerWriteHook(rootCtx, agent.ctx, io, bridge?.observations, {
            autoReadEnabled: switches.writeAutoRead,
          }),
        );
      }
      if (active.read) {
        // WHY: the shell hook serves bash output through the read seam, so it follows `read`.
        disposers.push(registerShellHook(rootCtx, agent.ctx, deps));
      }
      // WHY: registered last: the observer then sits closest to the tool body, so
      // WHY: its duration is the call itself rather than the hooks wrapped around it.
      disposers.push(registerToolObserver(agent.ctx, metrics));
    } catch (error) {
      disposeReverse(disposers);
      throw error;
    }
    return () => {
      disposeReverse(disposers);
    };
  });
}

/**
 * Register one mutation tool definition, keeping the rest of the toolset alive
 * when its name is already taken. A scoped registration collision is a
 * composition fault, not a reason to leave the agent with no read tool; hiding
 * the native editors without the replacement would be worse, so the caller
 * skips the hide layer when this returns null.
 */
function registerMutationTool(
  rootCtx: Context,
  agent: Agent,
  deps: ToolDependencies,
  build: (deps: ToolDependencies) => ToolDefinition,
): { readonly name: string; readonly dispose: () => void } | null {
  try {
    const agentTools = toolsOfAgent(agent);
    if (agentTools === undefined) throw new Error("agent tools registry is unavailable");
    const definition = build(deps);
    return { name: definition.name, dispose: agentTools.register(definition) };
  } catch (error) {
    warnVia(
      rootCtx,
      `mutation tool registration failed for agent ${agent.id}: ${
        error instanceof Error ? error.message : String(error)
      }; the tool and the native-tool hide layer stay off for this agent`,
    );
    return null;
  }
}

/**
 * Register one optional tool definition, keeping the rest of the toolset alive when its
 * name is already taken by the composition. Unlike the mutation tools this lane has no
 * fallback: a collision turns that one schema off for this agent and warns.
 */
function registerToolQuietly(
  rootCtx: Context,
  agent: Agent,
  definition: ToolDefinition,
  lane: string,
): (() => void) | undefined {
  try {
    const agentTools = toolsOfAgent(agent);
    if (agentTools === undefined) throw new Error("agent tools registry is unavailable");
    return agentTools.register(definition);
  } catch (error) {
    warnVia(
      rootCtx,
      `${lane} tool registration failed for agent ${agent.id} (${definition.name}): ${
        error instanceof Error ? error.message : String(error)
      }; that tool stays off for this agent`,
    );
    return undefined;
  }
}

/** Run disposers in reverse registration order, once each. */
function disposeReverse(disposers: Array<() => void>): void {
  while (disposers.length > 0) {
    const dispose = disposers.pop();
    dispose?.();
  }
}

/**
 * Report one infrastructure failure through the host logger.
 *
 * WHY a shared helper: every caller here is a best-effort side channel —
 * telemetry, observation publishing — whose fault must never surface as the
 * tool call's own error.
 */
function warnVia(rootCtx: Context, message: string): void {
  rootCtx.logger.warn(`dsh-hashline-edit: ${message}`);
}

/**
 * Per-root plugin state so a config change can reconcile agents that are already
 * live: the plugin row's config update reloads this fiber, and the new `apply`
 * re-mounts every known agent with the new switches instead of only new ones.
 */
interface PluginState {
  /** Every agent this root context has mounted (survives a fiber reload). */
  readonly agents: Set<Agent>;
  /** The current install disposer per agent. */
  readonly installs: Map<Agent, () => void>;
}

const pluginStates = new WeakMap<Context, PluginState>();

/** Enumerate the live agents from the host's agent registry, when the service is reachable. */
function liveAgentsFrom(rootCtx: Context): Agent[] {
  try {
    const service =
      (rootCtx as { agents?: { list?: () => Agent[] } }).agents ??
      (rootCtx.get("agents") as { list?: () => Agent[] } | undefined);
    return typeof service?.list === "function" ? service.list() : [];
  } catch {
    return [];
  }
}

/** Whether the root scope exposes the guidance registry `apply` mirrors into. */
function hasSystemPrompt(ctx: Context): boolean {
  return (
    typeof (ctx as { systemPrompt?: { section?: unknown } }).systemPrompt?.section === "function"
  );
}

/** Mount the plugin and reconcile live agents on every (re)apply. */
/** Mount the plugin and reconcile live agents on every (re)apply. */
export function apply(rootCtx: Context, config: PluginConfig = {}): void {
  // WHY: mount the vendored tools only in a real host root. A test double or a minimal
  // WHY: composition has no inject/tools service, where the mount would only warn.
  const mountTools =
    resolveSwitches(config).tools &&
    typeof (rootCtx as { inject?: unknown }).inject === "function" &&
    (rootCtx as { get?: (name: string) => unknown }).get?.("tools") !== undefined;
  if (mountTools) {
    // WHY: mount the vendored glob + msys_bash tools so this plugin owns the toolset;
    // WHY: a mount failure is a capability loss for each agent, never a load error.
    // WHY: the getter reads the live volatile `bashProxy` on every command, so a save
    // WHY: reaches the next msys_bash call without re-mounting the vendored tool.
    void mountCompactTools(
      rootCtx,
      () => bashProxyEnv(resolveSwitches(config).bashProxy, process.env),
      () => resolveSwitches(config).msysAdapter,
    ).catch((error: unknown) => {
      rootCtx.logger?.warn(
        `dsh-hashline-edit: compact tools mount failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }
  // WHY: one sink per plugin install; `undefined` keeps every tool path allocation-free.
  const metrics = createToolMetrics(
    metricSinkFromEnv(process.env, (error) => {
      rootCtx.logger.warn(
        `dsh-hashline-edit: metrics sink failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }),
  );
  let state = pluginStates.get(rootCtx);
  if (state === undefined) {
    state = { agents: new Set<Agent>(), installs: new Map<Agent, () => void>() };
    pluginStates.set(rootCtx, state);
  }
  const current = state;
  const reconcile = (agent: Agent): void => {
    const previous = current.installs.get(agent);
    if (previous !== undefined) {
      current.installs.delete(agent);
      try {
        previous();
      } catch {
        // WHY: a stale disposer from a previous load must never block the new mount.
      }
    }
    try {
      current.installs.set(agent, installAgentTools(rootCtx, agent, metrics, config));
    } catch (error) {
      rootCtx.logger.warn(
        `dsh-hashline-edit: failed to install tools for agent ${agent.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };
  // WHY: one effect owns everything this fiber brings: the root guidance mirror, the two
  // WHY: agent listeners, the volatile reconciler and every per-agent install. Every tool
  // WHY: registers on its agent's own scope and nowhere else, so a switch cannot leave a
  // WHY: stale root-layer definition behind for the agents to inherit.
  rootCtx.effect(() => {
    const disposers: Array<() => void> = [];
    // WHY: an invalid bashProxy disables the overlay, so say so once per changed value
    // WHY: instead of silently letting the shell fall back without the operator knowing.
    let warnedBashProxy: string | undefined;
    const warnInvalidBashProxy = (): void => {
      const switches = resolveSwitches(config);
      const raw = switches.bashProxy;
      if (raw === warnedBashProxy) return;
      warnedBashProxy = raw;
      if (switches.tools && resolveBashProxy(raw).invalid) {
        warnVia(
          rootCtx,
          "bashProxy is not a valid http(s) proxy URL; the bundled msys_bash keeps the inherited proxy environment",
        );
      }
    };
    warnInvalidBashProxy();
    // WHY: the prompt UI reads global sections, so the guidance is mirrored at root scope;
    // WHY: the agent-scoped sections still own the live prompt.
    let refreshGuidance = (): void => {};
    if (hasSystemPrompt(rootCtx)) {
      const installGuidance = (): (() => void) => {
        const switches = resolveSwitches(config);
        return registerGuidanceSections(
          rootCtx,
          rootCtx,
          guidanceToggles(switches, anchoredSurfaces(switches)),
        );
      };
      let guidance = installGuidance();
      refreshGuidance = () => {
        guidance();
        guidance = installGuidance();
      };
      disposers.push(() => guidance());
    }
    // WHY: prune agents the host no longer lists (a disposed session), then mount every
    // WHY: remaining live agent with the current switches. On the very first load this is
    // WHY: empty; on a config reload it re-mounts the existing sessions.
    const live = liveAgentsFrom(rootCtx);
    if (live.length > 0) {
      const alive = new Set(live);
      const gone: Agent[] = [];
      for (const known of current.agents) if (!alive.has(known)) gone.push(known);
      for (const agent of gone) current.agents.delete(agent);
      for (const agent of live) current.agents.add(agent);
    }
    for (const agent of current.agents) reconcile(agent);
    disposers.push(
      rootCtx.on("agent/created", ({ agent }) => {
        current.agents.add(agent);
        reconcile(agent);
      }),
    );
    disposers.push(
      rootCtx.on("agent/disposed", ({ agent }) => {
        current.agents.delete(agent);
        const dispose = current.installs.get(agent);
        if (dispose !== undefined) {
          current.installs.delete(agent);
          try {
            dispose();
          } catch {
            // WHY: disposal is best-effort; the agent scope is already unwinding.
          }
        }
      }),
    );
    // WHY: the switches are volatile, so saving them updates the running fiber's references
    // WHY: in place instead of reloading it. React by re-mounting the root guidance mirror and
    // WHY: every live agent, so every switch takes effect immediately.
    const onEvent = rootCtx.on as unknown as (event: string, handler: () => void) => () => void;
    if (typeof onEvent === "function") {
      disposers.push(
        onEvent.call(rootCtx, "loader/volatile-update", () => {
          warnInvalidBashProxy();
          refreshGuidance();
          for (const agent of current.agents) reconcile(agent);
        }),
      );
    }
    // WHY: when the plugin row is disabled the fiber unloads; lift every per-agent
    // WHY: registration so no tool outlives the switch. The known-agent set is kept so a
    // WHY: re-enable remounts the same sessions even without the agent service.
    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose();
        } catch {
          // WHY: one failing disposer must not orphan the rest.
        }
      }
      for (const dispose of current.installs.values()) {
        try {
          dispose();
        } catch {
          // WHY: one failing disposer must not orphan the rest.
        }
      }
      current.installs.clear();
    };
  }, "dsh-hashline-edit: install");
}
