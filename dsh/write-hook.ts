/**
 * Guard + auto-read around the built-in `write` tool for the dsh host layer.
 *
 * Two listeners hang off the agent's own tool scope:
 *
 *  - `tools/pre-execute` refuses a submitted write whose lines reproduce a row
 *    this session was served for the same file (a copied `HASH│content` echo)
 *    before any bytes reach disk;
 *  - `tools/post-execute` re-reads a successful write and appends the anchored
 *    rows to the model-facing result, so the model holds fresh anchors without
 *    paying for a separate `read`.
 *
 * Both run at the agent's scope, so they only ever see that agent's calls.
 * Infrastructure failures fail OPEN: a broken store or an unreadable file must
 * never block an otherwise valid write, and a failed auto-read leaves the
 * write's own result untouched.
 *
 * WHY the served-session seam is the fork core's, not the older reference's:
 * the pi-better-edit v2.16 core this fork ports owns served state in
 * `src/served-session` and matches an echo on **session + path + canon
 * evidence** (`findServedHashEcho`), not on a positional same-line prefix. That
 * is a deliberate, stricter delta from `dsh-better-edit` v1.2's same-line
 * wording: the anchor must have been served for this file, and the copied line
 * must reproduce the served line's canon digest. A shape-only `HASH│…` line is
 * never refused, because the tool never gates on the shape of a line.
 *
 * M1 uses the local node:fs core (see `dsh/README.md` §ctx.fs deferral), so the
 * `io` argument is accepted for the fixed host seam but the auto-read and the
 * served-state lookup stay on the core path the read/edit tools use — sharing
 * one path keeps the auto-read's anchors resolvable by the next edit.
 *
 * @module dsh-hashline-edit/write-hook
 */

import type { Context } from "@deepseek-ai/cordis";
import type {
  PostToolDecision,
  PreToolDecision,
  ToolExecution,
  ToolExecutionResult,
} from "@deepseek-ai/dsh-tools";

import { prepareFile } from "../src/file-content/index.js";
import { resolveTarget } from "../src/fs-write.js";
import { lineHashes } from "../src/hashline/hash-identity.js";
import { toCwd } from "../src/paths.js";
import { createSessionHandle } from "../src/served-session/index.js";
import {
  buildServedWriteMessage,
  clearServedRefusals,
  findServedHashEcho,
  trackServedWriteRefusal,
} from "../src/served-session/serve-render.js";
import { snapshotHashFor, upsertSnapshotsFor } from "../src/snapshot-store/index.js";
import { SERVED_MAX_LINES } from "../src/constants.js";
import { splitLines } from "../src/utils.js";
import type { FileIO, FsObservationChannel } from "./contracts.js";
import {
  DEFAULT_ENCODING_CONFIG,
  decodeForOpen,
  encodeForSave,
  encodingStateFor,
  lossyDegradeWarning,
  recordEncodingState,
  stateFromDecode,
  versionOfStat,
  type EncodingState,
} from "./encoding.js";

/** The heading the post-write auto-read appends to the write result. */
export const AUTO_READ_HEADING = "--- Auto-read (hashline anchors) ---";

/** The served evidence the guard compares a submitted write against. */
export interface ServedSnapshot {
  /** Anchors served for this session and path, by served position (null = never served). */
  readonly served: readonly (string | null)[];
  /** Canon digests parallel to `served` (null = no evidence for that position). */
  readonly canonDigests: readonly (string | null)[];
}

/** A write's captured encoding state: the restore target taken before the tool wrote. */
interface CapturedEncodingState {
  readonly absolutePath: string;
  readonly state: EncodingState;
}

/** Bound on pending per-call captures; a write whose post hook never runs must not leak. */
const MAX_PENDING_ENCODING_WRITES = 64;

/** Everything the hook needs from the host, injectable for tests. */
export interface WriteHookDeps {
  /** Resolve a model-supplied path against the session cwd; must match the read/edit path keys. */
  resolvePath(rawPath: string, cwd: string, signal?: AbortSignal): Promise<string>;
  /** Load what this session was served for the resolved path. */
  loadServedState(sessionKey: string, absolutePath: string): Promise<ServedSnapshot>;
  /** Read + serve the just-written file, returning the model-facing anchored text. */
  autoRead(rawPath: string, cwd: string, sessionKey: string, signal?: AbortSignal): Promise<string>;
  /**
   * Optional pre-write capture of the encoding state this write must restore.
   * WHY before the write: the write changes the file version the state is gated
   * on, so a capture taken afterwards could never match what the read recorded.
   */
  captureEncodingState?(
    rawPath: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<CapturedEncodingState | undefined>;
  /**
   * Optional host step between the committed write and the auto-read: re-encode
   * the built-in tool's UTF-8 bytes to the captured encoding. Returns a
   * model-facing warning when the bytes had to stay UTF-8.
   */
  finalizeWrite?(
    captured: CapturedEncodingState | undefined,
    rawPath: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
  /**
   * Optional host observation channel. The encoding finish below can write bytes
   * of this plugin's own, and the read-back is what re-observes the file for the
   * host's read-before-write guard.
   */
  readonly observations?: FsObservationChannel;
  /** Host diagnostic sink; the hook must never throw through this. */
  warn(message: string): void;
}

/** The two listeners the hook installs. */
export interface WriteHooks {
  preExecute(exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision>;
  postExecute(
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision>;
}

interface WriteRequest {
  readonly rawPath: string;
  readonly content: string;
}

interface SessionLike {
  readonly id?: string;
  readonly header?: { readonly cwd?: string };
}

interface AgentLike {
  readonly session?: SessionLike;
  readonly ctx?: { readonly get?: (name: string) => unknown };
}

interface WorkingDirectoryLike {
  get(session: SessionLike): string;
}

interface LoggerLike {
  warn(message: string): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The write request a built-in `write` call carries. The dsh built-in uses
 * `file_path`; `path` is accepted for the legacy spelling the reference host
 * tolerated. Anything else is not a request this hook understands.
 */
function writeRequest(exec: ToolExecution): WriteRequest | undefined {
  const args = exec.arguments as Record<string, unknown> | undefined;
  const rawPath = args?.file_path ?? args?.path;
  const content = args?.content;
  if (typeof rawPath !== "string" || typeof content !== "string") return undefined;
  return { rawPath, content };
}

/**
 * The execution's working directory and session key. Mirrors the read/edit
 * tools' context derivation: the live `workingDirectory` service when the scope
 * can see it, else the session header's creation directory. A session-less call
 * has no served state to compare against, so it skips the guard.
 */
function execContext(exec: ToolExecution): { cwd: string; sessionKey: string | undefined } {
  const agent = exec.agent as unknown as AgentLike | undefined;
  const session = agent?.session;
  const get = agent?.ctx?.get;
  const workingDirectory =
    typeof get === "function" && agent?.ctx !== undefined
      ? (get.call(agent.ctx, "workingDirectory") as Partial<WorkingDirectoryLike> | undefined)
      : undefined;
  const cwd =
    session !== undefined &&
    workingDirectory !== undefined &&
    typeof workingDirectory.get === "function"
      ? workingDirectory.get(session)
      : (session?.header?.cwd ?? process.cwd());
  const sessionKey = session?.id !== undefined && session.id.length > 0 ? session.id : undefined;
  return { cwd, sessionKey };
}

/**
 * Why this write must be denied: the submitted lines reproduce a served row for
 * this session and file. `undefined` means no evidence, which is the only
 * spelling of "allow" here (a candidate that merely looks like a row is not
 * evidence).
 */
async function servedHashEchoReason(
  deps: WriteHookDeps,
  rawPath: string,
  content: string,
  cwd: string,
  sessionKey: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  const absolutePath = await deps.resolvePath(rawPath, cwd, signal);
  signal?.throwIfAborted();
  const snapshot = await deps.loadServedState(sessionKey, absolutePath);
  const lines = splitLines(content);
  const echo = findServedHashEcho(lines, snapshot.served, snapshot.canonDigests, 1);
  if (echo === undefined) return undefined;
  const offendingLine = lines[echo.k - 1] ?? "";
  const count = trackServedWriteRefusal(sessionKey, absolutePath, offendingLine);
  return buildServedWriteMessage({
    path: rawPath,
    line: echo.line,
    hash: echo.hash,
    servedLine: echo.servedLine,
    count,
  });
}

/**
 * Compose the two write listeners around one dependency set. The returned
 * functions are the test surface: the host registration below is a thin
 * `agentCtx.on` binding over them.
 */
export function createWriteHooks(deps: WriteHookDeps): WriteHooks {
  // WHY: keyed by call id — the encoding a write must restore is captured before
  // WHY: the tool writes, and it is consumed by that call's post-execute listener.
  const capturedByCall = new Map<string, CapturedEncodingState>();
  function rememberCapture(callId: string, captured: CapturedEncodingState | undefined): void {
    if (captured === undefined) return;
    capturedByCall.delete(callId);
    capturedByCall.set(callId, captured);
    while (capturedByCall.size > MAX_PENDING_ENCODING_WRITES) {
      for (const oldest of capturedByCall.keys()) {
        capturedByCall.delete(oldest);
        break;
      }
    }
  }
  return {
    async preExecute(exec, next) {
      if (exec.name !== "write") return next();
      const request = writeRequest(exec);
      if (request === undefined) return next();
      const { cwd, sessionKey } = execContext(exec);
      if (sessionKey === undefined) return next();
      try {
        const reason = await servedHashEchoReason(
          deps,
          request.rawPath,
          request.content,
          cwd,
          sessionKey,
          exec.signal,
        );
        if (reason !== undefined) return { kind: "deny", reason };
        const captured = await deps.captureEncodingState?.(request.rawPath, cwd, exec.signal);
        rememberCapture(exec.callId, captured);
        return next();
      } catch (error) {
        if (exec.signal.aborted) throw error;
        deps.warn(`pre-write hash-echo guard failed open: ${errorMessage(error)}`);
        return next();
      }
    },

    async postExecute(exec, result, next) {
      const captured = capturedByCall.get(exec.callId);
      capturedByCall.delete(exec.callId);
      const decision = await next();
      if (exec.name !== "write" || result.isError || decision.kind !== "accept") return decision;
      // WHY: a custom value projection has no content channel to extend; leave it exactly as the tool produced it rather than replacing its value.
      if ("value" in decision) return decision;
      const request = writeRequest(exec);
      if (request === undefined) return decision;
      const { cwd, sessionKey } = execContext(exec);
      if (sessionKey === undefined) return decision;
      try {
        const absolutePath = await deps.resolvePath(request.rawPath, cwd, exec.signal);
        // WHY: only with a capture: that is exactly when the encoding finish below
        // WHY: rewrites bytes itself, and that write is one the host's provider path
        // WHY: never sees (the built-in write dispatched its own intent already).
        if (captured !== undefined) {
          await deps.observations?.announceWrite(absolutePath, exec, exec.signal);
        }
        const finalizedWarning = await deps.finalizeWrite?.(
          captured,
          request.rawPath,
          cwd,
          exec.signal,
        );
        const text = await deps.autoRead(request.rawPath, cwd, sessionKey, exec.signal);
        // WHY: after the read-back: the auto-read restores this session's view of
        // WHY: the file, and the observation must carry the post-write version.
        await deps.observations?.publish(absolutePath, exec, {
          fresh: true,
          signal: exec.signal,
        });
        return {
          kind: "accept",
          content: [
            ...(decision.content ?? result.content),
            ...(finalizedWarning === undefined
              ? []
              : [{ type: "text" as const, text: finalizedWarning }]),
            { type: "text", text: `\n\n${AUTO_READ_HEADING}\n${text}` },
          ],
        };
      } catch (error) {
        if (exec.signal.aborted) throw error;
        deps.warn(`auto-read after write failed: ${errorMessage(error)}`);
        return decision;
      }
    },
  };
}

/**
 * Capture the encoding this file was read in, before the write changes its
 * version. WHY not re-resolve in the post hook: the state is version-gated, and
 * the committed write always moves the version past what the read recorded.
 */
async function captureEncodingStateForWrite(
  io: FileIO,
  rawPath: string,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<CapturedEncodingState | undefined> {
  const absolutePath = await resolveTarget(toCwd(rawPath, cwd));
  const state = encodingStateFor(absolutePath, versionOfStat(await io.stat(absolutePath, signal)));
  if (state === undefined || (state.encoding === "utf8" && !state.hasBOM)) return undefined;
  return { absolutePath, state };
}

/**
 * Re-encode a completed built-in `write` to the encoding this file was read in.
 *
 * WHY this step exists: dsh's built-in write only speaks UTF-8, so a UTF-16 or
 * legacy code-page file would silently change encoding on a whole-file write.
 * The recorded state is inverted over the written text here; a legacy code page
 * that cannot represent the new text stays UTF-8 and returns a model-facing
 * warning, so the degradation is never silent.
 */
async function finalizeWrittenEncoding(
  io: FileIO,
  captured: CapturedEncodingState,
  _signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const { absolutePath, state } = captured;
  try {
    const written = new TextDecoder("utf-8", { fatal: true }).decode(await io.read(absolutePath));
    const saved = encodeForSave(written, state);
    await io.write(absolutePath, saved.bytes);
    recordEncodingState(absolutePath, {
      ...saved.state,
      version: versionOfStat(await io.stat(absolutePath).catch(() => undefined)),
    });
    return saved.degraded ? lossyDegradeWarning(state) : undefined;
  } catch {
    return (
      `Warning: the file stays UTF-8 because restoring the recorded ${state.encoding} encoding ` +
      "failed. Re-read the file before the next edit."
    );
  }
}

/**
 * The production auto-read: decode the written bytes through the host encoding
 * governance, render + record the same served page the `read` tool does, and
 * return the model-facing preview. Materializing the snapshot and the served
 * leases in ONE transaction is the read path's contract — a lease must never
 * outlive a missing snapshot.
 */
async function defaultAutoRead(
  io: FileIO,
  rawPath: string,
  cwd: string,
  sessionKey: string,
  signal?: AbortSignal,
): Promise<string> {
  const absolutePath = await resolveTarget(toCwd(rawPath, cwd));
  // WHY: the recorded encoding is the hint — after a built-in write on a legacy
  // WHY: or UTF-16 file the bytes are decoded through this same state, so the
  // WHY: auto-read must not fall back to a bare UTF-8 admission.
  const version = versionOfStat(await io.stat(absolutePath, signal).catch(() => undefined));
  const recorded = encodingStateFor(absolutePath, version);
  const decoded = decodeForOpen(await io.read(absolutePath, signal), DEFAULT_ENCODING_CONFIG, {
    displayPath: rawPath,
    ...(recorded === undefined ? {} : { encodingHint: recorded.encoding }),
  });
  const prepared = await prepareFile(rawPath, cwd, {
    ...(signal === undefined ? {} : { signal }),
    maxLines: SERVED_MAX_LINES,
    noPersist: true,
    preloadedFile: { kind: "text", text: decoded.text },
  });
  if (prepared.kind !== "text") {
    throw new Error(`auto-read target is a ${prepared.kind}, not text`);
  }
  const isFullRead = prepared.truncation === undefined;
  // WHY: re-derive when the page dropped lines: a materialization commits the WHOLE file lineage, so its hash array must cover every line, exactly as the read path fullHashesFor does. No persist here; the batch below is the only writer.
  const fullHashes =
    prepared.fileHashes.length === prepared.lineTotals.split
      ? prepared.fileHashes
      : await lineHashes(prepared.normalized, prepared.absolutePath, undefined, undefined, false);
  await upsertSnapshotsFor([
    {
      descriptor: {
        path: prepared.absolutePath,
        snapshotHash: snapshotHashFor(prepared.normalized),
        lineCount: prepared.lineTotals.split,
        hashes: fullHashes,
        content: prepared.normalized,
      },
      options: {
        retireLeases: true,
        leases: { sessionKey, rows: prepared.served },
      },
    },
  ]);
  const handle = createSessionHandle(sessionKey, prepared.absolutePath);
  // WHY: mirror-only: the leases already committed with the snapshot above.
  await handle.recordEpoch({
    rows: prepared.served,
    lineCount: prepared.lineTotals.visible,
    ...(isFullRead ? { fullReadHashes: fullHashes } : {}),
    isFullRead,
  });
  // WHY: bind the recorded encoding to the version this auto-read observed, so
  // WHY: the next save inverts exactly these bytes and a stale entry cannot steer it.
  recordEncodingState(prepared.absolutePath, stateFromDecode(decoded, version));
  // WHY: the committed write is the clear boundary for the refusal tally; the pre-write guard must keep the count for a resubmission.
  clearServedRefusals(sessionKey, prepared.absolutePath);
  return prepared.preview;
}

/** The production dependency set: the byte seam plus core served state, core read pipeline, local paths. */
export function defaultWriteHookDeps(
  warn: (message: string) => void,
  io: FileIO,
  observations?: FsObservationChannel,
): WriteHookDeps {
  return {
    async resolvePath(rawPath, cwd, signal) {
      signal?.throwIfAborted();
      // WHY: absolute inputs pass through toCwd and relative ones normalize against the session directory, then resolveTarget canonicalizes so the key matches the read/edit tools (both use the same core path helpers).
      return resolveTarget(toCwd(rawPath, cwd));
    },
    async loadServedState(sessionKey, absolutePath) {
      const handle = createSessionHandle(sessionKey, absolutePath);
      const served = await handle.load();
      let canonDigests: (string | null)[];
      try {
        canonDigests = await handle.loadCanonDigests();
      } catch (error) {
        // WHY: no canon evidence means no refusal evidence (fail closed on the guard, never a shape-only refusal); the host still sees the fault.
        warn(`failed to load served canon digests: ${errorMessage(error)}`);
        canonDigests = [];
      }
      return { served, canonDigests };
    },
    async captureEncodingState(rawPath, cwd, signal) {
      return captureEncodingStateForWrite(io, rawPath, cwd, signal);
    },
    async finalizeWrite(captured, _rawPath, _cwd, signal) {
      return captured === undefined ? undefined : finalizeWrittenEncoding(io, captured, signal);
    },
    autoRead(rawPath, cwd, sessionKey, signal) {
      return defaultAutoRead(io, rawPath, cwd, sessionKey, signal);
    },
    ...(observations === undefined ? {} : { observations }),
    warn,
  };
}

function warnVia(rootCtx: Context, message: string): void {
  const logger = (rootCtx as unknown as { logger?: Partial<LoggerLike> }).logger;
  if (typeof logger?.warn === "function") logger.warn(`dsh-hashline-edit: ${message}`);
}

/**
 * Register the write integration for one agent on its own scope layer.
 *
 * @param rootCtx - host context, used only for diagnostics.
 * @param agentCtx - the agent's scoped context; the listeners see only that
 *   agent's tool calls.
 * @param io - the host byte seam: the auto-read decodes through it and the
 *   post-write step inverts the recorded encoding with it.
 * @returns the exact disposer that unregisters both listeners.
 */
export function registerWriteHook(
  rootCtx: Context,
  agentCtx: Context,
  io: FileIO,
  observations?: FsObservationChannel,
): () => void {
  const hooks = createWriteHooks(
    defaultWriteHookDeps((message) => warnVia(rootCtx, message), io, observations),
  );
  const disposeGuard = agentCtx.on("tools/pre-execute", (exec, next) =>
    hooks.preExecute(exec, next),
  );
  const disposeAutoRead = agentCtx.on("tools/post-execute", (exec, result, next) =>
    hooks.postExecute(exec, result, next),
  );
  return () => {
    disposeGuard();
    disposeAutoRead();
  };
}
