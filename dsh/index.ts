/**
 * dsh-hashline-edit host plugin entry.
 *
 * On every `agent/created`, install the hashline tools on the AGENT's
 * own scope layer so they shadow the preset's built-in `read` for that
 * agent (nearest layer wins in dsh's tool registry) and unwind automatically
 * when the agent is disposed. The native `write`, `edit` and
 * `str_replace_editor` schemas are hidden on the same scope so `apply_patch`
 * is the only file-mutation entry point; the write hook still integrates a
 * built-in `write` when a profile chooses to keep it visible.
 *
 * `inject` deliberately lists only `tools` and `systemPrompt`: the read-path
 * `ctx.fs` bridge is optional and resolved with `ctx.get`, so a minimal
 * composition still loads with the local `node:fs` fallback. apply_patch and
 * undo stay local-only (the M5 bridge covers reads; M6 owns mutation).
 * @module dsh-hashline-edit
 */
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { ToolDependencies } from "./contracts.js";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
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
import { buildUndoTool } from "./tools/undo.js";
import { registerWriteHook } from "./write-hook.js";

/** Cordis plugin name used by loader diagnostics. */
export const name = "dsh-hashline-edit";

/**
 * Services this plugin's per-agent install touches directly. Optional host
 * services are resolved with `ctx.get` inside `dsh/sandbox.ts` instead.
 */
export const inject = ["tools", "systemPrompt"];

/** The plugin configuration the loader passes as the second `apply` argument. */
export interface PluginConfig {
  /**
   * Hide the native `write`/`edit`/`str_replace_editor` tools so every file
   * mutation goes through `apply_patch`. Defaults to true. A whole-file
   * replacement is one `*** Update File:` identity hunk over the served range.
   */
  hideNativeWriteTools?: boolean;
  /** Extra global tool names to hide alongside the native write set. */
  hiddenToolNames?: readonly string[];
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
): void {
  agent.ctx.effect(() => {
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
      // WHY: one read-expansion provider per agent install, so that agent's reads
      // WHY: share the provider's grammar handle cache and first-use fetch budget.
      const spanProvider = createDefaultReadSpanProvider(coreIo);
      const readDefinition: ToolDefinition = buildReadTool(deps, { spanProvider });
      const undoDefinition: ToolDefinition = buildUndoTool(deps);
      disposers.push(agent.ctx.tools.register(readDefinition));
      const applyPatch = registerApplyPatchTool(rootCtx, agent, deps);
      if (applyPatch !== null) {
        disposers.push(applyPatch.dispose);
        // WHY: the hide layer is installed only here — never before the
        // WHY: replacement exists, and never when registration was skipped.
        disposers.push(
          registerNativeToolHiding(rootCtx, agent.ctx, {
            toolName: applyPatch.name,
            scope: agent,
            hideNativeWriteTools: config.hideNativeWriteTools ?? true,
            ...(config.hiddenToolNames === undefined
              ? {}
              : { hiddenToolNames: config.hiddenToolNames }),
          }),
        );
      }
      disposers.push(agent.ctx.tools.register(undoDefinition));
      disposers.push(registerGuidanceSections(rootCtx, agent.ctx));
      disposers.push(registerWriteHook(rootCtx, agent.ctx, io, bridge?.observations));
      // WHY: registered last: the observer then sits closest to the tool body, so
      // WHY: its duration is the call itself rather than the hooks wrapped around it.
      disposers.push(registerToolObserver(agent.ctx, metrics));
      disposers.push(registerShellHook(rootCtx, agent.ctx, deps));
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
 * Register the apply_patch definition, keeping the rest of the toolset alive
 * when its name is already taken. A scoped registration collision is a
 * composition fault, not a reason to leave the agent with no read/undo tools;
 * hiding the native editors without the replacement would be worse, so the
 * caller skips the hide layer when this returns null.
 */
function registerApplyPatchTool(
  rootCtx: Context,
  agent: Agent,
  deps: ToolDependencies,
): { readonly name: string; readonly dispose: () => void } | null {
  try {
    const definition = buildApplyPatchTool(deps);
    return { name: definition.name, dispose: agent.ctx.tools.register(definition) };
  } catch (error) {
    warnVia(
      rootCtx,
      `apply_patch registration failed for agent ${agent.id}: ${
        error instanceof Error ? error.message : String(error)
      }; the tool and the native-tool hide layer stay off for this agent`,
    );
    return null;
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

/** Mount the plugin: install the hashline toolset on every new agent. */
export function apply(rootCtx: Context, config: PluginConfig = {}): void {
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
  const installed = new WeakSet<Agent>();
  rootCtx.on("agent/created", ({ agent }) => {
    if (installed.has(agent)) return;
    installed.add(agent);
    try {
      installAgentTools(rootCtx, agent, metrics, config);
    } catch (error) {
      rootCtx.logger.warn(
        `dsh-hashline-edit: failed to install tools for agent ${agent.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  });
}
