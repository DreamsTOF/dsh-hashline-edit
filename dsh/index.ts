/**
 * dsh-hashline-edit host plugin entry.
 *
 * On every `agent/created`, install the hashline tools on the AGENT's
 * own scope layer so they shadow the preset's built-in `read` for that
 * agent (nearest layer wins in dsh's tool registry) and unwind automatically
 * when the agent is disposed. The native `edit`/`str_replace_editor` are hidden
 * only while this plugin's own `edit` registers, and the native `apply_patch`
 * only while this plugin's own `apply_patch` registers — in an edit-only profile
 * the native `apply_patch` is hidden too — so the plugin's own tools own precise
 * and batch text changes; the host's built-in `write` stays visible and
 * is integrated by the write hook.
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
import { resolveCodegraphInvocation } from "./codegraph/cli.js";
import { resolveRgInvocation } from "./rg/cli.js";
import { buildCodegraphTools } from "./codegraph/tools.js";
import { buildDiagnosticsTools } from "./diagnostics/tools.js";
import { buildRgTool } from "./rg/tools.js";
import { applyConfigRowGutter, type RowGutter } from "../src/hashline/row-mode.js";
import { configureAnchorSpace } from "../src/hashline/hash-identity.js";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { registerWriteHook } from "./write-hook.js";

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
  codegraph: Schema.boolean().default(false).volatile(),
  codegraphPath: Schema.string().default("").volatile(),
  diagnostics: Schema.boolean().default(false).volatile(),
  rg: Schema.boolean().default(true).volatile(),
  rgPath: Schema.string().default("").volatile(),
  writeAutoRead: Schema.boolean().default(false).volatile(),
  rowGutter: Schema.string().default("arrow").volatile(),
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
   * Expose the codegraph graph tools (`codegraph_explore`, `codegraph_node`,
   * `codegraph_context`, `codegraph_search`, `codegraph_callers`, `codegraph_callees`,
   * `codegraph_impact`, `codegraph_implementations`). Defaults to false; they need the
   * external `codegraph` CLI (1.6.4+) and a repository indexed by it. The three source
   * tools serve their blocks as `HASH│content` rows, so their files are editable by anchor.
   */
  codegraph?: boolean;
  /**
   * Executable used for codegraph calls. Empty uses the first `codegraph` on `PATH`;
   * set it when the CLI lives outside `PATH` or a specific install must be pinned.
   */
  codegraphPath?: string;
  /**
   * Expose the `diagnostics` tool: run `cargo check`, `cargo clippy` or `tsc` over a project
   * and return its errors and warnings as `HASH│content` rows served around each reported
   * line, so the following `edit`/`apply_patch` needs no separate `read`. Defaults to false;
   * it needs that toolchain on the machine, and a missing one is reported as call text.
   */
  diagnostics?: boolean;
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
   * Row rendering mode. `arrow` (default) prefixes each served row with `12→`; `native` uses
   * `12: `; `bare` shows no line numbers at all — rows are bare `HASH│content` and anchors are
   * drawn from the full base62 space (no codebook, no digit reservation). Changing the mode is a
   * fresh anchor generation, so served rows are simply re-read.
   */
  rowGutter?: "arrow" | "native" | "bare";
}

/** The feature switches after the shipped defaults are applied. */
export interface ResolvedSwitches {
  readonly read: boolean;
  readonly applyPatch: boolean;
  readonly edit: boolean;
  readonly codegraph: boolean;
  readonly codegraphPath: string;
  readonly diagnostics: boolean;
  readonly rg: boolean;
  readonly rgPath: string;
  readonly writeAutoRead: boolean;
  readonly rowGutter: RowGutter;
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

/** Resolve the configured row-gutter mode string to a valid RowGutter (invalid → arrow). */
function rowGutterValue(value: unknown): RowGutter {
  const raw = stringValue(value, "arrow");
  return raw === "native" || raw === "bare" ? raw : "arrow";
}

/** Resolve the plugin's switches with the shipped defaults: read, apply_patch and rg on; edit, codegraph, diagnostics and the write auto-read off. */
export function resolveSwitches(config: PluginConfig = {}): ResolvedSwitches {
  const fields = config as Record<string, unknown>;
  return {
    read: switchValue(fields.read, true),
    applyPatch: switchValue(fields.applyPatch, true),
    edit: switchValue(fields.edit, false),
    codegraph: switchValue(fields.codegraph, false),
    codegraphPath: stringValue(fields.codegraphPath, ""),
    diagnostics: switchValue(fields.diagnostics, false),
    rg: switchValue(fields.rg, true),
    rgPath: stringValue(fields.rgPath, ""),
    writeAutoRead: switchValue(fields.writeAutoRead, false),
    rowGutter: rowGutterValue(fields.rowGutter),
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
  applyConfigRowGutter(switches.rowGutter);
  configureAnchorSpace();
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
      if (switches.read) {
        // WHY: one read-expansion provider per agent install, so that agent's reads
        // WHY: share the provider's grammar handle cache and first-use fetch budget.
        const spanProvider = createDefaultReadSpanProvider(coreIo);
        disposers.push(agentTools.register(buildReadTool(deps, { spanProvider })));
      }
      const registered: string[] = [];
      if (switches.applyPatch) {
        const applyPatch = registerMutationTool(rootCtx, agent, deps, buildApplyPatchTool);
        if (applyPatch !== null) {
          registered.push(applyPatch.name);
          disposers.push(applyPatch.dispose);
        }
      }
      if (switches.edit) {
        const edit = registerMutationTool(rootCtx, agent, deps, buildEditTool);
        if (edit !== null) {
          registered.push(edit.name);
          disposers.push(edit.dispose);
        }
      }
      if (switches.codegraph) {
        // WHY: a missing CLI must not remove the schemas — the call itself explains what
        // WHY: to install, and an absent tool would silently send the model back to grep.
        const codegraph = {
          resolution: resolveCodegraphInvocation({ explicitPath: switches.codegraphPath }),
        };
        for (const definition of buildCodegraphTools(deps, codegraph)) {
          const dispose = registerToolQuietly(rootCtx, agent, definition, "codegraph");
          if (dispose !== undefined) disposers.push(dispose);
        }
      }
      if (switches.diagnostics) {
        // WHY: the same lane as codegraph — a missing toolchain is call text, so the schema
        // WHY: registers unconditionally and the model gets guidance instead of a silent gap.
        for (const definition of buildDiagnosticsTools(deps)) {
          const dispose = registerToolQuietly(rootCtx, agent, definition, "diagnostics");
          if (dispose !== undefined) disposers.push(dispose);
        }
      }
      if (switches.rg) {
        // WHY: the same lane as codegraph and diagnostics — a machine without `rg` must not lose
        // WHY: the schema (the call itself returns install guidance), and the ripgrep location is
        // WHY: resolved per call so a PATH or `rgPath` change is seen without a re-registration.
        const rg = buildRgTool({
          resolveRg: () => resolveRgInvocation({ explicitPath: switches.rgPath }),
        });
        const dispose = registerToolQuietly(rootCtx, agent, rg, "rg");
        if (dispose !== undefined) disposers.push(dispose);
      }
      if (registered.length > 0 || switches.rg) {
        // WHY: the hide layer is installed only after a replacement registered — hiding the
        // WHY: native editors without one would leave the profile with no precise-edit entry
        // WHY: point — and also while `rg` is on, because the native `grep` it replaces is a
        // WHY: DIFFERENT name: no scoped registration can shadow it, so the hide lane owns its
        // WHY: removal and the brief it used to carry. It denies only the native names this
        // WHY: plugin replaces: registering `edit` hides the native `edit`/`str_replace_editor`,
        // WHY: and the same-name probe hides the native `apply_patch` only when the plugin
        // WHY: registers its own; the host's built-in `write` stays visible.
        disposers.push(
          registerNativeToolHiding(rootCtx, agent.ctx, {
            toolNames: registered,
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
            scope: agent,
          }),
        );
      }
      disposers.push(registerGuidanceSections(rootCtx, agent.ctx, switches));
      // WHY: `write` stays visible, so its hook follows the anchor consumers, not
      // WHY: `read`: without it a served `HASH│` echo can be written back, and no
      // WHY: fresh anchors or post-write `fs/observed` follow a successful write.
      if (switches.read || switches.applyPatch || switches.edit) {
        disposers.push(
          registerWriteHook(rootCtx, agent.ctx, io, bridge?.observations, {
            autoReadEnabled: switches.writeAutoRead,
          }),
        );
      }
      if (switches.read) {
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

/** Mount the plugin and reconcile live agents on every (re)apply. */
export function apply(rootCtx: Context, config: PluginConfig = {}): void {
  const switches = resolveSwitches(config);
  applyConfigRowGutter(switches.rowGutter);
  configureAnchorSpace();
  // WHY: the prompt UI reads preset/global sections, so the same guidance is also
  // WHY: registered at root scope; the agent-scoped sections still own the live prompt.
  if (
    typeof (rootCtx as { systemPrompt?: { section?: unknown } }).systemPrompt?.section ===
    "function"
  ) {
    rootCtx.effect(
      () => registerGuidanceSections(rootCtx, rootCtx, switches),
      "dsh-hashline-edit: root guidance",
    );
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
  // WHY: root registration mirrors tool-pwsh so tool schemas reach the prompt UI
  // WHY: before an agent-scoped shadow exists; per-agent install stays the live switch layer.
  if (typeof (rootCtx as { tools?: { register?: unknown } }).tools?.register === "function") {
    const rootIo = createLocalFileIO();
    const rootDeps: ToolDependencies = {
      io: rootIo,
      sandbox: new FsSandboxController(rootCtx),
      coreIo: createCoreReadIo(rootIo),
      ...(metrics === undefined ? {} : { metrics }),
    };
    rootCtx.effect(() => {
      const disposers: Array<() => void> = [];
      try {
        if (switches.read) {
          disposers.push(
            rootCtx.tools.register(
              buildReadTool(rootDeps, {
                spanProvider: createDefaultReadSpanProvider(rootDeps.coreIo),
              }),
            ),
          );
        }
        if (switches.applyPatch) {
          disposers.push(rootCtx.tools.register(buildApplyPatchTool(rootDeps)));
        }
        if (switches.edit) {
          disposers.push(rootCtx.tools.register(buildEditTool(rootDeps)));
        }
        if (switches.codegraph) {
          const codegraph = {
            resolution: resolveCodegraphInvocation({ explicitPath: switches.codegraphPath }),
          };
          for (const definition of buildCodegraphTools(rootDeps, codegraph)) {
            try {
              disposers.push(rootCtx.tools.register(definition));
            } catch (error) {
              rootCtx.logger.warn(
                `dsh-hashline-edit: root codegraph tool registration failed for ${definition.name}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          }
        }
        if (switches.diagnostics) {
          for (const definition of buildDiagnosticsTools(rootDeps)) {
            try {
              disposers.push(rootCtx.tools.register(definition));
            } catch (error) {
              rootCtx.logger.warn(
                `dsh-hashline-edit: root diagnostics tool registration failed for ${definition.name}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          }
        }
        if (switches.rg) {
          try {
            disposers.push(
              rootCtx.tools.register(
                buildRgTool({
                  resolveRg: () => resolveRgInvocation({ explicitPath: switches.rgPath }),
                }),
              ),
            );
          } catch (error) {
            rootCtx.logger.warn(
              `dsh-hashline-edit: root rg tool registration failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      } catch (error) {
        disposeReverse(disposers);
        rootCtx.logger.warn(
          `dsh-hashline-edit: root tool registration failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return () => disposeReverse(disposers);
    }, "dsh-hashline-edit: root tools");
  }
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
  // WHY: prune agents the host no longer lists (a disposed session), then mount
  // WHY: every remaining live agent with the current switches. On the very first
  // WHY: load this is empty; on a config reload it re-mounts the existing sessions.
  const live = liveAgentsFrom(rootCtx);
  if (live.length > 0) {
    const alive = new Set(live);
    const gone: Agent[] = [];
    for (const known of current.agents) if (!alive.has(known)) gone.push(known);
    for (const agent of gone) current.agents.delete(agent);
    for (const agent of live) current.agents.add(agent);
  }
  for (const agent of current.agents) reconcile(agent);
  rootCtx.on("agent/created", ({ agent }) => {
    current.agents.add(agent);
    reconcile(agent);
  });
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
  });
  // WHY: the switches are volatile, so saving them updates the running
  // WHY: fiber's references in place instead of reloading it. React to that
  // WHY: by re-mounting every live agent with the new snapshot — real-time.
  const onEvent = rootCtx.on as unknown as (event: string, handler: () => void) => unknown;
  if (typeof onEvent === "function") {
    onEvent.call(rootCtx, "loader/volatile-update", () => {
      for (const agent of current.agents) reconcile(agent);
    });
  }
  // WHY: when the plugin row is disabled the fiber unloads; lift every per-agent
  // WHY: registration so no tool outlives the switch. The known-agent set is kept
  // WHY: so a re-enable remounts the same sessions even without the agent service.
  if (typeof rootCtx.effect === "function") {
    rootCtx.effect(() => () => {
      for (const dispose of current.installs.values()) {
        try {
          dispose();
        } catch {
          // WHY: one failing disposer must not orphan the rest.
        }
      }
      current.installs.clear();
    });
  }
}
