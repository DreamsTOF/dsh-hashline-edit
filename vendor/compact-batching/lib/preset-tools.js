/**
 * Publishes the vendored dsh-ops `glob` capability and its `glob_result` pager
 * into the agent scope of compact-batching sessions only. The official `glob`
 * is masked with a same-name scope-local registration AND an inherited-layer
 * deny (`tools.restrict({ deny: ['glob'] })`): the registration shadows the
 * native definition, while the deny is the fail-closed backstop for the window
 * before the registration lands and for a PTC root, where the inherited native
 * binding would otherwise survive. Both unwind on detach, restoring the
 * official tool exactly.
 * Windows-only by construction: the vendored worker binary ships for win32-x64
 * only, and POSIX keeps the official glob plus the host bash tool.
 */
import { NativeFileTools } from '../vendor/dsh-ops/lib/projections/native/runtime.js'
import { definition as ptcDefinition } from '../vendor/dsh-ops/lib/projections/ptc/contract.js'
import { resolveWorker } from '../vendor/dsh-ops/lib/execution/files.js'
import { mountResultLifecycle } from '../vendor/dsh-ops/lib/kernel/result-lifecycle.js'

/** One lifecycle mount per injected context: an inject callback may run again on reload. */
const lifecycleMounted = new WeakSet()
import { createMsysBashTool, MSYS_BASH_TOOL } from './msys-bash.js'

/** Model-facing names this package publishes for the file capability. */
export const GLOB_TOOL = 'glob'
export const RESULT_TOOL = 'glob_result'
/** The pager's RAW capability name; the model-facing name comes from publicToolName(). */
export const RAW_RESULT_TOOL = 'result'
/** The tool dsh-ops publishes once its own official-glob replacement is live. */
const CONTESTED_TOOL = 'ops_glob'

/**
 * Publish the file tools for every compact-batching agent scope.
 *
 * @param root - root Cordis context (services are resolved from here).
 * @param options - preset predicate, validated config, and log prefix.
 */
export function mountPresetTools(root, { config, isPreset, name = 'dsh-compact-batching' }) {
  // The vendored worker and the pinned MSYS2 payload are both win32-x64 artefacts.
  if (process.platform !== 'win32' || process.arch !== 'x64') return
  root.inject(['tools', 'subprocess', 'sandboxPolicy', 'systemPrompt'], ctx => {
    const tools = ctx.get('tools')
    if (tools === undefined) throw new Error(name + ': the tools service is required')
    if (!lifecycleMounted.has(ctx)) { lifecycleMounted.add(ctx); try { mountResultLifecycle(ctx) } catch (error) { console.error('dsh-compact-batching: result lifecycle mount failed: ' + String(error?.message ?? error)) } }
    const report = (message, level = 'warn') => {
      let line = name + ': ' + message
      try { ctx.logger?.[level]?.(line) } catch { /* logger is optional */ }
      // A publication failure must be visible even when this scope has no logger.
      if (level !== 'info') console.error(line)
    }
    const entries = new Map()
    let runtime
    let stopped = false

    const ensureRuntime = () => {
      if (runtime !== undefined) return runtime
      runtime = new NativeFileTools({
        ctx,
        config: {
          workerPath: resolveWorker({ binaryPath: config.globBinaryPath }),
          required: config.globRequired,
          denyCredentialReads: config.denyCredentialReads,
          toolCallTimeoutMs: config.toolCallTimeoutMs,
          // Passed through: the vendored invoke reads it from this same config object.
          // Locked off: the index path matches substring/prefix, not globs, so enabling it would drift semantics.
          indexCache: false,
        },
        report,
      })
      return runtime
    }

    const attach = async (agent) => {
      if (stopped || entries.has(agent) || !agent?.ctx || !isPreset(agent)) return
      const entry = { agent, fiber: undefined, scoped: undefined, disposers: [] }
      entries.set(agent, entry)
      try {
        // dsh-ops publishes ops_glob only while its own replacement is live. Do not
        // double-publish the same capability: yield and say so.
        // Under a PTC root `get()` lists only `run_code`, so this interlock cannot
        // see another provider's binding; the preset mounts no dsh-ops plugin, so
        // it stays idle and the file capability is published unconditionally.
        if (tools.get(CONTESTED_TOOL, agent) !== undefined) {
          report('dsh-ops ' + CONTESTED_TOOL + ' is live; leaving its glob replacement in charge', 'info')
          // Remember the yield instead of holding an empty entry, so a later tools/change
          // can hand the capability back once dsh-ops stops publishing it.
          entry.yielded = true
          return
        }
        const fileTools = ensureRuntime()
        await fileTools.start([])
        // A detach (agent disposed, preset switched) can land while this attachment
        // awaits; publishing into an untracked scope would leak the registrations.
        if (stopped || entries.get(agent) !== entry) return
        // A plugin fiber under the agent context is what makes the layer an agent
        // scope: tools.register() derives its scope from the service's own ctx.
        entry.fiber = agent.ctx.plugin({ inject: ['tools'], apply(scoped) { entry.scoped = scoped } })
        await entry.fiber
        if (stopped || entries.get(agent) !== entry) {
          void Promise.resolve().then(() => entry.fiber?.dispose()).catch(() => undefined)
          return
        }
        const scopedTools = entry.scoped?.get?.('tools')
        if (scopedTools === undefined) throw new Error('the agent scope exposes no tools service')
        const definitions = [
          ptcDefinition(GLOB_TOOL, (args, exec) => fileTools.call(GLOB_TOOL, args, exec)),
          ptcDefinition(RAW_RESULT_TOOL, (args, exec) => fileTools.call(RAW_RESULT_TOOL, args, exec)),
        ]
        // The MSYS2 shell is published beside the file capability; a failure here is
        // reported and leaves the glob tools intact.
        if (tools.get('ops_bash', agent) !== undefined) {
          report('dsh-ops ops_bash is live; leaving its shell in charge', 'info')
        } else {
          try { definitions.push(createMsysBashTool({ ctx, config, report })) }
          catch (error) { report(MSYS_BASH_TOOL + ' publication skipped: ' + String(error?.message ?? error)) }
        }
        // 0.3.0: deny the inherited native glob first (fail-closed backstop), then
        // register each tool independently. A scope-local registration stays visible
        // through its own deny (restrictions apply only to inherited names), so the
        // model still resolves exactly one glob — this bundle's — even under a PTC
        // root where the native binding would otherwise remain in the program.
        try { entry.disposers.push(scopedTools.restrict({ deny: [GLOB_TOOL] })) }
        catch (error) { report('deny inherited glob failed: ' + String(error?.message ?? error)) }
        for (const definition of definitions) {
          try { entry.disposers.push(scopedTools.register(definition)) }
          catch (error) { report('publish ' + definition.name + ' failed: ' + String(error?.message ?? error)) }
        }
      } catch (error) {
        // A failed publication is a capability loss for this agent, never a turn failure.
        report('glob publication failed: ' + String(error?.message ?? error))
        detach(agent)
      }
    }

    const detach = (agent) => {
      const entry = entries.get(agent)
      if (entry === undefined) return
      entries.delete(agent)
      for (const dispose of entry.disposers.splice(0)) {
        try { dispose() } catch (error) { report('glob registration cleanup failed: ' + String(error)) }
      }
      void Promise.resolve().then(() => entry.fiber?.dispose()).catch(error => report('glob scope disposal failed: ' + String(error)))
    }

    ctx.on('agent/created', ({ agent }) => { void attach(agent) })
    ctx.on('agent/disposed', ({ agent }) => { detach(agent) })
    ctx.on('tools/change', () => {
      for (const [agent, entry] of entries) {
        if (entry.yielded !== true || tools.get(CONTESTED_TOOL, agent) !== undefined) continue
        entries.delete(agent)
        void attach(agent)
      }
    })
    ctx.on('session/event', (_session, event) => {
      if (event?.type === 'agent-preset/selected') {
        for (const agent of ctx.get('agents')?.list?.() ?? []) {
          if (isPreset(agent)) void attach(agent)
          else if (entries.has(agent)) detach(agent)
        }
      }
    })
    ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      const result = await next()
      const agent = context?.agent ?? context?.scope
      if (agent !== undefined && entries.has(agent) && !isPreset(agent)) detach(agent)
      return result
    })
    ctx.effect(() => () => {
      stopped = true
      for (const agent of [...entries.keys()]) detach(agent)
      void runtime?.stop().catch(error => report('glob runtime stop failed: ' + String(error)))
    }, name + ': preset tools lifecycle')
    for (const agent of ctx.get('agents')?.list?.() ?? []) if (isPreset(agent)) void attach(agent)
  })
}
