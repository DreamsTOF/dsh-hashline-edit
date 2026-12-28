/**
 * The MSYS2-backed `msys_bash` tool.
 *
 * Parameter surface mirrors the host bash tool (command, description,
 * workdir, run_in_background, sandbox_permissions, justification); the await
 * threshold is the promoteAfterMs config default, not a parameter.
 *
 * Execution targets the vendored MSYS2 `usr/bin/bash.exe` only: PATH, MSYSTEM
 * and TMPDIR come from `msysEnv`, so a command never silently runs under the
 * host's own bash. Restricted modes route through the vendored MSYS IPC proxies
 * (`confinedBash`); full access spawns the payload directly.
 * The host plugin's `bashProxyEnv` config hook contributes a proxy overlay
 * (default http://127.0.0.1:7897) to every child environment, so network tools
 * work without the agent being told a proxy.
 *
 * Background calls register with the host job registry so `job_output` and
 * `job_kill` own the lifecycle; sandbox escalation delegates to the host's own
 * `approveEscalation` sequence and fails closed when that API is unavailable.
 */
import { homedir, tmpdir } from 'node:os'
import { readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { prepareMsys, msysEnv } from './msys2-payload.js'
import { dshHome, ensureArchive } from './msys2-archive.js'
import { confinedBash } from '../vendor/dsh-ops/lib/bash-ipc.js'
import { resolveSessionDirectory } from '../vendor/dsh-ops/lib/adapter/dsh/working-directory.js'
import { recordSettledSpill } from '../vendor/dsh-ops/lib/shells/spill-ledger.js'
import { noteSpillSettled } from '../vendor/dsh-ops/lib/shells/spill-retention-runtime.js'

export const MSYS_BASH_TOOL = 'msys_bash'
const DEFAULT_PROMOTE_MS = 30_000
const MAX_TIMEOUT_MS = 600_000
const DEFAULT_GRACE_MS = 3_000
const DEFAULT_MAX_OUTPUT_BYTES = 64_000
const MAX_SPILL_BYTES = 64 * 1024 * 1024
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PAYLOAD_DIR = join(PACKAGE_ROOT, 'vendor', 'msys2')

/** The model-facing prompt lives in prompts/msys-bash-tool.md so it can be edited
 * without touching code. The whole file is the description; line breaks collapse to
 * single spaces because the tool schema carries one string. */
const TOOL_DESCRIPTION = readFileSync(join(PACKAGE_ROOT, 'prompts', 'msys-bash-tool.md'), 'utf8')
  .replace(/\r?\n/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()

const BASH_PARAMETERS = {
  command: { type: 'string', description: 'Bash command to run in a fresh shell.' },
  description: { type: 'string', description: 'Optional. Short active-voice summary of the command (5-10 words), shown in the UI and used as the background job label. Omit for throwaway commands.' },
  workdir: { type: 'string', description: 'Working directory; relative paths resolve against the session workspace.' },
  timeoutMs: { type: 'number', description: 'Optional. Foreground await threshold in milliseconds (1000-600000, default promoteAfterMs). A command that outlives it keeps running as a background job and returns its jobId; pass run_in_background for long tasks.' },
  run_in_background: { type: 'boolean', description: 'Start a long command without a process timeout. Keep jobId and continue other work. Expect a completion notice. Do not wait or poll immediately.' },
  sandbox_permissions: { type: 'string', description: 'Widen this call\'s sandbox mode for one invocation; requires justification and a user approval.' },
  justification: { type: 'string', description: 'Reason for the requested sandbox_permissions, shown in the approval prompt.' },
}

const BASH_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  // Output schemas are raw JSON Schema: requiredness is an object-level array,
  // never the per-property `required: true` annotation the parameter DSL uses.
  required: ['status', 'stdout', 'stderr', 'truncated', 'workdir', 'shell'],
  properties: {
    status: { type: 'string' },
    exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    signal: { type: 'string' },
    stdout: { type: 'string' },
    stderr: { type: 'string' },
    truncated: { type: 'boolean' },
    workdir: { type: 'string' },
    shell: { type: 'string' },
    jobId: { type: 'string' },
    awaitingApproval: { type: 'boolean' },
    promoted: { type: 'boolean' },
    awaitMs: { type: 'number' },
    stdoutSpillPath: { type: 'string' },
    stderrSpillPath: { type: 'string' },
    encoding: { type: 'string' },
    hints: { type: 'array', items: { type: 'string' } },
    error: { type: 'object' },
  },
}

function failure(code, message, workdir = '') {
  return { status: code === 'POLICY_DENIED' ? 'rejected' : 'failed', exitCode: null, stdout: '', stderr: '', truncated: false, workdir, shell: MSYS_BASH_TOOL,
    error: { code, message } }
}

function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Build the argv and environment for one execution at a given policy mode, applying the
 * HOME pin, the command adapter, and under a restricted mode the MSYS IPC runtime plus DSH
 * confinement. Throws a coded error (EXECUTOR_UNAVAILABLE / POLICY_DENIED) so callers can map
 * it to a failure.
 */
async function resolveExecution(ctx, { bash, root, tmpDir, command, policy, signal, config, adapter }) {
  let env = msysEnv(root, process.env, tmpDir)
  // The sandbox may redirect HOME into a per-session copy, which silently splits the
  // child from the user's real config (npm/git then read the wrong profile). Pin the
  // child to the real profile; filesystem ACLs still confine what it may touch.
  const realHome = hostHome()
  if (realHome !== '') {
    env.HOME = realHome
    env.USERPROFILE = realHome
    const driveMatch = /^([A-Za-z]:)(.*)$/.exec(realHome)
    if (driveMatch !== null) { env.HOMEDRIVE = driveMatch[1]; env.HOMEPATH = driveMatch[2] }
  }
  const mode = policy?.mode
  let runtime
  if (mode !== undefined && mode !== 'danger-full-access') {
    try {
      runtime = confinedBash(bash, { home: dshHome(), source: 'msys2' })
    } catch (error) {
      throw codedError('EXECUTOR_UNAVAILABLE', 'Restricted-mode MSYS2 runtime is unavailable: ' + String(error?.message ?? error))
    }
    env = { ...env, ...(runtime.env ?? {}) }
  }
  // The host plugin supplies the proxy overlay as a live getter; merge it after the
  // runtime env so a restricted runtime cannot drop it, and keep the ambient env when off.
  const proxyEnv = typeof config?.bashProxyEnv === 'function' ? config.bashProxyEnv() : undefined
  if (proxyEnv !== undefined && Object.keys(proxyEnv).length > 0) env = { ...env, ...proxyEnv }
  let plannedCommand = command
  let plan
  if (adapter !== undefined) {
    const context = adapter.createContext({ root, tmpDir, home: realHome, dshHome: dshHome() })
    env = adapter.buildEnv(env, context)
    plan = adapter.planCommand(command, context, env)
    plannedCommand = plan.command
  }
  let argv = [bash, '-c', plannedCommand]
  if (runtime !== undefined) {
    argv = [runtime.file, ...argv.slice(1)]
    const sandbox = ctx.get('sandbox')
    // The IPC proxies only make MSYS runnable under confinement; they do not confine.
    if (typeof sandbox?.confine !== 'function') throw codedError('EXECUTOR_UNAVAILABLE', 'Restricted mode requires the sandbox service to confine this command.')
    try {
      const confined = await sandbox.confine(argv, policy, signal)
      argv = confined.argv ?? argv
    } catch (error) {
      throw codedError('POLICY_DENIED', 'The sandbox refused this command: ' + String(error?.message ?? error))
    }
  }
  return { argv, env, plan }
}

/**
 * The user's real profile. The host process is unsandboxed, so USERPROFILE (or
 * HOMEDRIVE+HOMEPATH) names the actual profile even when `os.homedir()` follows a
 * HOME the DSH sandbox redirected into a per-session copy.
 * @returns {string} the real profile directory.
 */
function hostHome() {
  const profile = process.env.USERPROFILE
  if (typeof profile === 'string' && profile !== '') return profile
  const drive = process.env.HOMEDRIVE, rest = process.env.HOMEPATH
  if (typeof drive === 'string' && drive !== '' && typeof rest === 'string' && rest !== '') return drive + rest
  return homedir()
}

/**
 * Map a `/`-rooted path to the drive-letter form Windows understands. MSYS and the
 * DSH file tools both produce `/c/foo` and `/d/foo`, which Node would otherwise read
 * against the host process's current drive; a drive-less `/` or `/tmp` is refused,
 * matching the dsh-ops shell layer's rule.
 * @param {unknown} value - the caller's workdir.
 * @returns {unknown} the drive-letter form, or the value unchanged.
 */
export function toWindowsPath(value) {
  if (typeof value !== 'string' || value === '' || !value.startsWith('/') || value.startsWith('//')) return value
  const match = /^\/([A-Za-z])(?:\/(.*))?$/.exec(value)
  if (match === null) throw new Error('INVALID_ARGS: ' + JSON.stringify(value) + ' starts with "/" but names no drive; write it as "D:/path" or "/d/path"')
  return match[1].toUpperCase() + ':\\' + (match[2] ?? '').replaceAll('/', '\\')
}

/** The host escalation API, resolved from the running install on first use. */
let sandboxApi
async function loadSandboxApi() {
  if (sandboxApi !== undefined) return sandboxApi
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const anchors = []
  if (process.env.DSH_INSTALL_DIR) anchors.push(process.env.DSH_INSTALL_DIR)
  if (process.argv[1]) anchors.push(process.argv[1])
  for (const anchor of anchors) {
    try {
      const target = /package\.json$/.test(anchor) || /\.[cm]?js$/.test(anchor) ? anchor : anchor + '/package.json'
      const file = createRequire(target).resolve('@deepseek-ai/dsh-sandbox')
      const module = await import(pathToFileURL(file).href)
      if (typeof module.approveEscalation === 'function' && typeof module.validateEscalationArgs === 'function') {
        sandboxApi = module
        return module
      }
    } catch { /* try the next anchor */ }
  }
  try {
    const module = await import('@deepseek-ai/dsh-sandbox')
    if (typeof module.approveEscalation === 'function' && typeof module.validateEscalationArgs === 'function') {
      sandboxApi = module
      return module
    }
  } catch { /* the host does not expose the escalation API */ }
  return undefined
}

async function computePayloadLocation(config) {
  const configured = typeof config.bashPath === 'string' && config.bashPath !== '' ? config.bashPath : undefined
  if (configured !== undefined) {
    // An explicit bashPath may name either the `usr` tree or bash.exe itself.
    if (/\.exe$/i.test(configured)) return { root: dirname(dirname(configured)), bash: configured, tmpDir: tmpdir() }
    return { root: configured, bash: join(configured, 'bin', 'bash.exe'), tmpDir: tmpdir() }
  }
  const { readFile } = await import('node:fs/promises')
  const manifest = JSON.parse(await readFile(join(PAYLOAD_DIR, 'manifest.json'), 'utf8'))
  const home = dshHome()
  const prepared = await prepareMsys({
    dshHome: home, manifest,
    resolveArchive: () => ensureArchive({ home, manifest, proxyEnv: config.bashProxyEnv?.() }),
  })
  return { root: prepared.root, bash: join(prepared.root, 'bin', 'bash.exe'), tmpDir: prepared.tmpDir }
}

/** Prepared payload for one configuration, memoized: preparation reads the 1.8 MB manifest
 * and hashes both integrity anchors, which must not happen on every command. */
let payloadCache
async function payloadLocation(config) {
  const key = JSON.stringify([config.bashPath, dshHome(), process.env.DSH_MSYS2_ROOT])
  if (payloadCache !== undefined && payloadCache.key === key) return payloadCache.value
  const value = computePayloadLocation(config)
  payloadCache = { key, value }
  try { return await value }
  catch (error) {
    if (payloadCache?.value === value) payloadCache = undefined
    throw error
  }
}

function resolvePromoteMs(configured, override) {
  const base = Number.isFinite(override) && override > 0
    ? override
    : Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_PROMOTE_MS
  return Math.min(Math.round(base), MAX_TIMEOUT_MS)
}

function currentAdapter(config) {
  const value = config?.msysAdapter
  const resolved = typeof value === 'function' ? value() : value
  return resolved !== null && typeof resolved === 'object' ? resolved : undefined
}

function resolveTimeoutOverride(adapter, input) {
  if (adapter !== undefined && typeof adapter.resolveTimeoutMs === 'function') {
    const resolved = adapter.resolveTimeoutMs(input)
    return Number.isFinite(resolved?.timeoutMs) && resolved.timeoutMs > 0 ? resolved.timeoutMs : undefined
  }
  const raw = input.timeoutMs
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.round(raw)))
  return undefined
}

function createCollectors(adapter, label) {
  if (adapter === undefined || typeof adapter.createCollector !== 'function') return undefined
  return {
    stdout: adapter.createCollector({ maxBytes: DEFAULT_MAX_OUTPUT_BYTES, spill: { maxBytes: MAX_SPILL_BYTES }, label: label + ':stdout' }),
    stderr: adapter.createCollector({ maxBytes: DEFAULT_MAX_OUTPUT_BYTES, spill: { maxBytes: MAX_SPILL_BYTES }, label: label + ':stderr' }),
  }
}

function attachCollectors(handle, collectors) {
  if (collectors === undefined) return
  handle?.stdout?.on?.('data', chunk => collectors.stdout.push(chunk))
  handle?.stderr?.on?.('data', chunk => collectors.stderr.push(chunk))
}

function readStreams(handle, collectors, from) {
  if (collectors !== undefined) {
    return { stdout: collectors.stdout.readFrom(from), stderr: collectors.stderr.readFrom(from) }
  }
  return {
    stdout: handle?.collected?.stdout?.readFrom(from) ?? { text: '', nextOffset: from, lossy: false },
    stderr: handle?.collected?.stderr?.readFrom(from) ?? { text: '', nextOffset: from, lossy: false },
  }
}

function pickEncoding(collectors) {
  if (collectors === undefined) return undefined
  for (const value of [collectors.stdout.encoding, collectors.stderr.encoding]) {
    if (typeof value === 'string' && value !== 'utf-8') return value
  }
  return undefined
}

/** Register the host spill files this call produced so retention can reclaim them. */
function recordSpills(streams, sessionId) {
  for (const stream of streams) {
    const spillPath = stream?.spillPath
    if (typeof spillPath !== 'string' || spillPath === '') continue
    let bytes = 0
    try { bytes = statSync(spillPath).size } catch { /* a vanished spill still gets an entry */ }
    try { recordSettledSpill({ path: spillPath, bytes, ...(sessionId ? { sessionId } : {}) }) } catch { /* retention is best effort */ }
  }
  try { noteSpillSettled() } catch { /* no mounted runtime is a no-op */ }
}

function spawnSpec(argv, cwd, env, signal, collectors) {
  return {
    argv,
    cwd,
    env,
    graceMs: DEFAULT_GRACE_MS,
    signal,
    // With an adapter the streams are piped raw so GBK/UTF-16 output can be decoded
    // without loss; the collector still spills truncated output for recovery.
    stdio: collectors !== undefined
      ? { stdin: { data: '' }, stdout: 'pipe', stderr: 'pipe' }
      : {
          stdin: { data: '' },
          stdout: { maxBytes: DEFAULT_MAX_OUTPUT_BYTES, spill: { maxBytes: MAX_SPILL_BYTES } },
          stderr: { maxBytes: DEFAULT_MAX_OUTPUT_BYTES, spill: { maxBytes: MAX_SPILL_BYTES } },
        },
  }
}

/**
 * Build the PTC-facing `msys_bash` definition.
 * @param {{ ctx: object, config: object, report: (m: string, l?: string) => void }} options
 * @returns {object} a ToolDefinition.
 */
export function createMsysBashTool({ ctx, config, report, sandboxApiLoader = loadSandboxApi }) {
  return {
    name: MSYS_BASH_TOOL,
    description: TOOL_DESCRIPTION,
    parameters: BASH_PARAMETERS,
    timeoutMs: MAX_TIMEOUT_MS,
    output: {
      schema: BASH_OUTPUT_SCHEMA,
      render: (_args, value) => {
        // Anything that ends up in the background answers with its job id alone:
        // run_in_background, a pending sandbox approval and a promoted foreground
        // command alike. Output, approval outcome and exit status are collected with
        // job_output, so the result text never carries a second, partial channel.
        if (value.jobId) return [{ type: 'text', text: value.jobId }]
        const lines = []
        if (value.stdout !== '') lines.push(value.stdout.replace(/\r?\n$/, ''))
        if (value.stderr !== '') lines.push('[stderr] ' + value.stderr.replace(/\r?\n$/, ''))
        if (value.stdout.includes('\uFFFD') || value.stderr.includes('\uFFFD')) lines.push('[output contains bytes that are not valid UTF-8; a Windows tool likely printed in a legacy code page such as GBK]')
        if (value.truncated) {
          lines.push('[output truncated]')
          if (value.stdoutSpillPath) lines.push('[full stdout: ' + value.stdoutSpillPath + ' — read it inside run_code with tools.read]')
          if (value.stderrSpillPath) lines.push('[full stderr: ' + value.stderrSpillPath + ' — read it inside run_code with tools.read]')
        }
        if (value.error) lines.push('[' + value.error.code + ': ' + value.error.message + ']')
        else if (value.exitCode !== null && value.exitCode !== undefined && value.exitCode !== 0) lines.push('[exit code: ' + value.exitCode + ']')
        if (Array.isArray(value.hints)) {
          for (const hint of value.hints) lines.push(String(hint))
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {}
      const adapter = currentAdapter(config)
      const hasCommand = typeof input.command === 'string' && input.command !== ''
      const aliasKeys = adapter?.acceptedAliasKeys ?? ['timeout', 'timeout_ms']
      const acceptedKeys = [...Object.keys(BASH_PARAMETERS), ...aliasKeys]
      const unknown = Object.keys(input).filter(key => !acceptedKeys.includes(key))
      if (unknown.length > 0) throw new Error('INVALID_ARGS: unknown argument(s) ' + unknown.join(', ') + '; accepted keys are ' + acceptedKeys.join(', '))
      if (!hasCommand) throw new Error('INVALID_ARGS: command is required')
      const label = typeof input.description === 'string' && input.description.trim() !== ''
        ? input.description.trim()
        : input.command.trim().slice(0, 60)
      const background = input.run_in_background === true
      const timeoutOverride = resolveTimeoutOverride(adapter, input)

      const subprocess = ctx.get('subprocess')
      if (typeof subprocess?.spawn !== 'function') return failure('EXECUTOR_UNAVAILABLE', 'The subprocess service is required.')

      let root, bash, tmpDir
      try { ({ root, bash, tmpDir } = await payloadLocation(config)) } catch (error) {
        return failure('EXECUTOR_UNAVAILABLE', 'MSYS2 payload is unavailable: ' + String(error?.message ?? error))
      }

      const rawWorkdir = typeof input.workdir === 'string' && input.workdir !== '' ? input.workdir : undefined
      const workdirContext = adapter !== undefined
        ? adapter.createContext({ root, tmpDir, home: hostHome(), dshHome: dshHome() })
        : undefined
      let cwd
      try {
        let basisCwd
        const absolute = workdirContext !== undefined
          ? adapter.isAbsoluteWorkdir(rawWorkdir, workdirContext)
          : rawWorkdir !== undefined && isAbsolute(toWindowsPath(rawWorkdir))
        if (!absolute) {
          const basis = await resolveSessionDirectory(ctx, exec.agent, exec.signal)
          basisCwd = basis.cwd
        }
        if (workdirContext !== undefined) {
          cwd = adapter.resolveWorkdir(rawWorkdir, workdirContext, basisCwd)
        } else {
          const mapped = rawWorkdir === undefined ? undefined : toWindowsPath(rawWorkdir)
          cwd = mapped === undefined ? basisCwd : (isAbsolute(mapped) ? mapped : resolve(basisCwd, mapped))
        }
      } catch (error) {
        const message = String(error?.message ?? error)
        if (message.startsWith('INVALID_ARGS:')) throw error
        return failure('EXECUTOR_UNAVAILABLE', 'The authoritative session cwd is unavailable: ' + message)
      }

      // Fail closed: without an authoritative policy we cannot know whether this command
      // is confined, so running it would silently grant full access.
      const policyService = ctx.get('sandboxPolicy')
      if (typeof policyService?.resolve !== 'function') return failure('EXECUTOR_UNAVAILABLE', 'The sandboxPolicy service is required to run a command.')
      let policy
      try { policy = policyService.resolve({ session: exec.agent?.session }) } catch (error) {
        return failure('EXECUTOR_UNAVAILABLE', 'DSH policy resolution failed: ' + String(error?.message ?? error))
      }

      // Escalation runs before any confinement decision, and fails closed: an unavailable
      // approval channel must never silently run the command at the wider mode. With a job
      // registry the approval and the command run as a background job, so a pending approval
      // never parks the whole run_code program; the model collects it with job_output.
      const escalationRequested = input.sandbox_permissions !== undefined
        || (typeof input.justification === 'string' && input.justification.trim() !== '')
      const sessionId = exec.agent?.session?.id
      if (escalationRequested) {
        if (policy?.mode === undefined) return failure('EXECUTOR_UNAVAILABLE', 'Sandbox escalation requires the sandboxPolicy service.')
        const jobs = ctx.get('jobs')
        if (typeof jobs?.start === 'function') {
          const api = await sandboxApiLoader()
          if (api === undefined) return failure('EXECUTOR_UNAVAILABLE', 'Sandbox escalation is unavailable: this host exposes no escalation API.')
          // validateEscalationArgs throws the host's INVALID_ARGS for a malformed request.
          api.validateEscalationArgs(input.sandbox_permissions, input.justification)
          const controller = new AbortController()
          const escalationCollectors = createCollectors(adapter, label)
          let handle
          let jobId
          try {
            jobId = jobs.start({
              kind: 'bash',
              label,
              toolCall: { callId: exec.callId, ...(exec.rootCallId ? { rootCallId: exec.rootCallId } : {}) },
              ...(sessionId ? { owner: sessionId } : {}),
              output: [
                { channel: 'stdout', read: from => readStreams(handle, escalationCollectors, from).stdout },
                { channel: 'stderr', read: from => readStreams(handle, escalationCollectors, from).stderr },
              ],
              run: () => ({
                cancel() { controller.abort() },
                done: (async () => {
                  let approvedMode
                  try {
                    approvedMode = await api.approveEscalation(
                      { requestedMode: input.sandbox_permissions, justification: input.justification, effectiveMode: policy.mode, subject: 'command' },
                      { approver: ctx.get('approval'), agent: exec.agent, callId: exec.callId, toolName: MSYS_BASH_TOOL, signal: controller.signal },
                    )
                  } catch (error) {
                    return { status: 'failed', detail: String(error?.message ?? error) }
                  }
                  let prepared
                  try {
                    prepared = await resolveExecution(ctx, { bash, root, tmpDir, command: input.command, policy: { ...policy, mode: approvedMode }, signal: controller.signal, config, adapter })
                  } catch (error) {
                    return { status: 'failed', detail: String(error?.message ?? error) }
                  }
                  try {
                    handle = subprocess.spawn(spawnSpec(prepared.argv, cwd, prepared.env, controller.signal, escalationCollectors))
                    attachCollectors(handle, escalationCollectors)
                  } catch (error) {
                    return { status: 'failed', detail: 'Could not start the MSYS2 bash process: ' + String(error?.message ?? error) }
                  }
                  const outcome = await handle.done
                  const escalationReads = readStreams(handle, escalationCollectors, 0)
                  recordSpills([escalationReads.stdout, escalationReads.stderr], sessionId)
                  return {
                    status: outcome.exitCode === 0 ? 'completed' : 'failed',
                    ...(outcome.exitCode === null ? {} : { exitCode: outcome.exitCode }),
                    detail: 'exit code: ' + String(outcome.exitCode),
                  }
                })(),
              }),
            })
          } catch (error) {
            return failure('EXECUTOR_UNAVAILABLE', 'Could not start the approval job: ' + String(error?.message ?? error), cwd)
          }
          return { status: 'running', jobId, awaitingApproval: true, stdout: '', stderr: '', truncated: false, workdir: cwd, shell: MSYS_BASH_TOOL }
        }
        // No job registry: keep the blocking approval so escalation still works, at the cost
        // of parking this call until the user answers.
        const api = await sandboxApiLoader()
        if (api === undefined) return failure('EXECUTOR_UNAVAILABLE', 'Sandbox escalation is unavailable: this host exposes no escalation API.')
        api.validateEscalationArgs(input.sandbox_permissions, input.justification)
        try {
          const approved = await api.approveEscalation(
            { requestedMode: input.sandbox_permissions, justification: input.justification, effectiveMode: policy.mode, subject: 'command' },
            { approver: ctx.get('approval'), agent: exec.agent, callId: exec.callId, toolName: MSYS_BASH_TOOL, signal: exec.signal },
          )
          policy = { ...policy, mode: approved }
        } catch (error) {
          return failure('POLICY_DENIED', 'The sandbox escalation was not approved: ' + String(error?.message ?? error))
        }
      }

      let argv, env, plan
      try {
        ({ argv, env, plan } = await resolveExecution(ctx, { bash, root, tmpDir, command: input.command, policy, signal: exec.signal, config, adapter }))
      } catch (error) {
        return failure(error.code ?? 'EXECUTOR_UNAVAILABLE', String(error?.message ?? error), cwd)
      }

      if (background) return executeBackground({ ctx, subprocess, argv, cwd, env, label, sessionId, adapter })
      return executeForeground({ ctx, config, exec, report, subprocess, argv, cwd, env, label, sessionId, adapter, plan, timeoutMs: timeoutOverride })

    },
  }
}


async function executeBackground({ ctx, subprocess, argv, cwd, env, label, sessionId, adapter }) {
  const jobs = ctx.get('jobs')
  if (typeof jobs?.start !== 'function') return failure('EXECUTOR_UNAVAILABLE', 'Background execution requires the jobs service.')
  const controller = new AbortController()
  const collectors = createCollectors(adapter, label)
  let handle
  let jobId
  try {
    jobId = jobs.start({
      kind: 'bash',
      label,
      ...(sessionId ? { owner: sessionId } : {}),
      output: [
        { channel: 'stdout', read: from => readStreams(handle, collectors, from).stdout },
        { channel: 'stderr', read: from => readStreams(handle, collectors, from).stderr },
      ],
      run() {
        handle = subprocess.spawn(spawnSpec(argv, cwd, env, controller.signal, collectors))
        attachCollectors(handle, collectors)
        return {
          cancel() { controller.abort() },
          done: handle.done.then(outcome => {
            const reads = readStreams(handle, collectors, 0)
            recordSpills([reads.stdout, reads.stderr], sessionId)
            return {
              status: outcome.exitCode === 0 ? 'completed' : 'failed',
              ...(outcome.exitCode === null ? {} : { exitCode: outcome.exitCode }),
              detail: 'exit code: ' + String(outcome.exitCode),
            }
          }, () => ({ status: 'failed', detail: 'the shell process could not be observed' })),
        }
      },
    })
  } catch (error) {
    return failure('EXECUTOR_UNAVAILABLE', 'Could not start the background job: ' + String(error?.message ?? error), cwd)
  }
  return { status: 'running', jobId, stdout: '', stderr: '', truncated: false, workdir: cwd, shell: MSYS_BASH_TOOL }
}

async function executeForeground({ ctx, config, exec, report, subprocess, argv, cwd, env, label, sessionId, adapter, plan, timeoutMs }) {
  const awaitMs = resolvePromoteMs(config?.promoteAfterMs, timeoutMs)
  const collectors = createCollectors(adapter, label)
  const controller = new AbortController()
  let timedOut = false
  const onAbort = () => controller.abort()
  exec.signal?.addEventListener?.('abort', onAbort)
  let handle
  try {
    handle = subprocess.spawn(spawnSpec(argv, cwd, env, controller.signal, collectors))
    attachCollectors(handle, collectors)
  } catch (error) {
    exec.signal?.removeEventListener?.('abort', onAbort)
    report('msys_bash spawn failed: ' + String(error?.message ?? error))
    return failure('EXECUTOR_UNAVAILABLE', 'Could not start the MSYS2 bash process: ' + String(error?.message ?? error), cwd)
  }
  // A foreground process is registered as a job at its start (the host bash
  // promoteOnTimeout shape): a command that outlives the await threshold keeps
  // running as that job and the call returns its id instead of killing it.
  // A registry refusal degrades to the old hard timeout, never a turn failure.
  const jobs = ctx.get('jobs')
  let jobId
  if (typeof jobs?.start === 'function') {
    try {
      jobId = jobs.start({
        kind: 'bash',
        label,
        toolCall: { callId: exec.callId, ...(exec.rootCallId ? { rootCallId: exec.rootCallId } : {}) },
        ...(sessionId ? { owner: sessionId } : {}),
        output: [
          { channel: 'stdout', read: from => readStreams(handle, collectors, from).stdout },
          { channel: 'stderr', read: from => readStreams(handle, collectors, from).stderr },
        ],
        run: () => ({
          cancel() { controller.abort() },
          done: handle.done.then(outcome => {
            const reads = readStreams(handle, collectors, 0)
            recordSpills([reads.stdout, reads.stderr], sessionId)
            return {
              status: outcome.exitCode === 0 ? 'completed' : 'failed',
              ...(outcome.exitCode === null ? {} : { exitCode: outcome.exitCode }),
              detail: 'exit code: ' + String(outcome.exitCode),
            }
          }, () => ({ status: 'failed', detail: 'the shell process could not be observed' })),
        }),
      })
    } catch (error) {
      report('msys_bash job registration refused; keeping the foreground timeout kill: ' + String(error?.message ?? error))
      jobId = undefined
    }
  }
  let timer
  if (jobId === undefined) timer = setTimeout(() => { timedOut = true; controller.abort() }, awaitMs)
  try {
    if (jobId !== undefined) {
      const view = await jobs.wait(jobId, awaitMs, sessionId)
      if (view?.status === 'running' || view?.status === 'stopping') {
        // jobs.read advances the job's model cursor, so the preview here does not
        // get re-sent by the next job_output (a direct collected read would not).
        const read = jobs.read(jobId, sessionId)
        let out = '', errText = ''
        for (const chunk of read?.chunks ?? []) {
          if (chunk.channel === 'stderr') errText += chunk.text
          else out += chunk.text
        }
        const spills = read?.job?.output?.spillPaths ?? []
        return {
          status: 'running',
          promoted: true,
          jobId,
          awaitMs,
          stdout: out,
          stderr: errText,
          truncated: Boolean(read?.lossy),
          workdir: cwd,
          shell: MSYS_BASH_TOOL,
          ...(typeof spills[0] === 'string' ? { stdoutSpillPath: spills[0] } : {}),
          ...(typeof spills[1] === 'string' ? { stderrSpillPath: spills[1] } : {}),
        }
      }
      try { jobs.remove(jobId, sessionId) } catch { /* the record settles on its own; removal is best effort */ }
    }
    const outcome = await handle.done
    const reads = readStreams(handle, collectors, 0)
    const stdout = reads.stdout
    const stderr = reads.stderr
    if (jobId === undefined) recordSpills([stdout, stderr], sessionId)
    const encoding = pickEncoding(collectors)
    const value = {
      status: timedOut ? 'failed' : outcome.exitCode === 0 ? 'completed' : 'failed',
      exitCode: outcome.exitCode,
      ...(outcome.signal ? { signal: String(outcome.signal) } : {}),
      stdout: stdout.text,
      stderr: stderr.text,
      truncated: Boolean(stdout.lossy || stderr.lossy),
      workdir: cwd,
      shell: MSYS_BASH_TOOL,
      ...(timedOut ? { error: { code: 'TIMEOUT', message: 'The command exceeded its ' + awaitMs + ' ms await threshold and was aborted; pass run_in_background for a long task.' } } : {}),
      ...(stdout.spillPath ? { stdoutSpillPath: stdout.spillPath } : {}),
      ...(stderr.spillPath ? { stderrSpillPath: stderr.spillPath } : {}),
      ...(encoding !== undefined ? { encoding } : {}),
    }
    const hints = adapter?.renderHints?.(plan, value) ?? []
    if (hints.length > 0) value.hints = hints
    return value
  } catch (error) {
    report('msys_bash spawn failed: ' + String(error?.message ?? error))
    return failure('EXECUTOR_UNAVAILABLE', 'Could not start the MSYS2 bash process: ' + String(error?.message ?? error), cwd)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    exec.signal?.removeEventListener?.('abort', onAbort)
  }
}
