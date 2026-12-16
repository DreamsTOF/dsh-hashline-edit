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
 *    With `outputFormat: "native"` the auto-read instead appends the host's native
 *    whole-file page (under `NATIVE_AUTO_READ_HEADING`) and records no served state.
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

import { decodeNormText, decodeUtf8Strict, prepareFile } from "../src/file-content/index.js";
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
import { DEFAULT_OUTPUT_FORMAT, type OutputFormat } from "./output-format.js";
import { renderNativeReadPage } from "./tools/read-native.js";

/** The heading the post-write auto-read appends to the write result. */
export const AUTO_READ_HEADING = "--- Auto-read (hashline anchors) ---";

/** The heading the post-write auto-read appends in the `native` output format. */
export const NATIVE_AUTO_READ_HEADING = "--- Auto-read (native format) ---";

/** The served evidence the guard compares a submitted write against. */
export interface ServedSnapshot {
  /** Anchors served for this session and path, by served position (null = never served). */
  readonly served: readonly (string | null)[];
  /** Canon digests parallel to `served` (null = no evidence for that position). */
  readonly canonDigests: readonly (string | null)[];
}

/** Everything the hook needs from the host, injectable for tests. */
export interface WriteHookDeps {
  /** Resolve a model-supplied path against the session cwd; must match the read/edit path keys. */
  resolvePath(rawPath: string, cwd: string, signal?: AbortSignal): Promise<string>;
  /** Load what this session was served for the resolved path. */
  loadServedState(sessionKey: string, absolutePath: string): Promise<ServedSnapshot>;
  /**
   * Read the just-written file and return the model-facing auto-read text: anchored rows in
   * the anchored format, or the native whole-file page in the native format.
   */
  autoRead(rawPath: string, cwd: string, sessionKey: string, signal?: AbortSignal): Promise<string>;
  /**
   * Optional host observation channel. The built-in write's own dispatch is what
   * observes the write itself, so the hook only publishes the auto-read's re-observation
   * here; a composition without the channel silently skips the announcement.
   */
  readonly observations?: FsObservationChannel;

  /**
   * Whether the post-write auto-read runs and appends the written file's anchored page to the
   * result. Absent or false returns the write's own result untouched — the native one-line
   * success — so the whole-file page is never injected unasked.
   */
  readonly autoReadEnabled?: boolean;

  /**
   * The configured output format. `native` makes the auto-read append the host's native
   * whole-file page (under {@link NATIVE_AUTO_READ_HEADING}) and record no served state.
   */
  readonly outputFormat?: OutputFormat;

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
        return next();
      } catch (error) {
        if (exec.signal.aborted) throw error;
        deps.warn(`pre-write hash-echo guard failed open: ${errorMessage(error)}`);
        return next();
      }
    },

    async postExecute(exec, result, next) {
      const decision = await next();
      if (exec.name !== "write" || result.isError || decision.kind !== "accept") return decision;
      // WHY: a custom value projection has no content channel to extend; leave it exactly as the tool produced it rather than replacing its value.
      if ("value" in decision) return decision;
      // WHY: the auto-read is opt-in. With it off the write returns exactly what the native
      // WHY: tool produced, so a caller's own content argument is never echoed back at full size.
      if (deps.autoReadEnabled !== true) return decision;
      const request = writeRequest(exec);
      if (request === undefined) return decision;
      const { cwd, sessionKey } = execContext(exec);
      if (sessionKey === undefined) return decision;
      try {
        const absolutePath = await deps.resolvePath(request.rawPath, cwd, exec.signal);
        const text = await deps.autoRead(request.rawPath, cwd, sessionKey, exec.signal);
        // WHY: after the read-back: the auto-read restores this session's view of
        // WHY: the file, and the observation must carry the post-write version.
        await deps.observations?.publish(absolutePath, exec, {
          fresh: true,
          signal: exec.signal,
        });
        // WHY: the native page carries no anchors, so it gets its own heading; the anchored
        // WHY: page keeps the heading its resolvable anchors are documented under.
        const heading =
          deps.outputFormat === "native" ? NATIVE_AUTO_READ_HEADING : AUTO_READ_HEADING;
        return {
          kind: "accept",
          content: [
            ...(decision.content ?? result.content),
            { type: "text", text: `\n\n${heading}\n${text}` },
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
 * The production auto-read: admit the written bytes as strict UTF-8, render +
 * record the same served page the `read` tool does, and return the model-facing
 * preview. Materializing the snapshot and the served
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
  // WHY: the built-in write only speaks UTF-8, so its bytes are admitted strictly
  // WHY: (BOM stripped) instead of guessed, exactly as the `read` tool admits them.
  const decoded = decodeUtf8Strict(await io.read(absolutePath, signal), rawPath);
  const prepared = await prepareFile(rawPath, cwd, {
    ...(signal === undefined ? {} : { signal }),
    maxLines: SERVED_MAX_LINES,
    noPersist: true,
    preloadedFile: { kind: "text", text: decoded },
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
  // WHY: the committed write is the clear boundary for the refusal tally; the pre-write guard must keep the count for a resubmission.
  clearServedRefusals(sessionKey, prepared.absolutePath);
  return prepared.preview;
}

/**
 * The native-format auto-read: admit the written bytes exactly as the `read` tool does —
 * strict UTF-8, BOM stripped, CRLF→LF — and render the whole-file native page. That page
 * serves no anchors, so nothing is recorded: no snapshot, no lease, no epoch and no refusal
 * clear.
 */
async function defaultNativeAutoRead(
  io: FileIO,
  rawPath: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  const absolutePath = await resolveTarget(toCwd(rawPath, cwd));
  const decoded = decodeUtf8Strict(await io.read(absolutePath, signal), rawPath);
  const norm = await decodeNormText(rawPath, cwd, {
    ...(signal === undefined ? {} : { signal }),
    preloadedFile: { kind: "text", text: decoded },
  });
  return renderNativeReadPage(norm.absolutePath, norm.normalized, undefined).text;
}

/** Options for the write integration. The auto-read is opt-in: absent means off. */
export interface WriteHookOptions {
  /**
   * Append the written file's anchored page to the `write` result so the next `edit` needs no
   * `read`. Off by default — the whole-file page is context the write call did not ask for.
   */
  readonly autoReadEnabled?: boolean;
  /** The configured output format; `native` appends the host's native whole-file page instead. */
  readonly outputFormat?: OutputFormat;
}

/** The production dependency set: the byte seam plus core served state, core read pipeline, local paths. */
export function defaultWriteHookDeps(
  warn: (message: string) => void,
  io: FileIO,
  observations?: FsObservationChannel,
  options: WriteHookOptions = {},
): WriteHookDeps {
  const outputFormat = options.outputFormat ?? DEFAULT_OUTPUT_FORMAT;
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
    autoRead(rawPath, cwd, sessionKey, signal) {
      return outputFormat === "native"
        ? defaultNativeAutoRead(io, rawPath, cwd, signal)
        : defaultAutoRead(io, rawPath, cwd, sessionKey, signal);
    },
    ...(observations === undefined ? {} : { observations }),
    ...(options.autoReadEnabled === true ? { autoReadEnabled: true } : {}),
    outputFormat,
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
 * @param io - the host byte seam: the auto-read decodes the written bytes through it.
 * @returns the exact disposer that unregisters both listeners.
 */
export function registerWriteHook(
  rootCtx: Context,
  agentCtx: Context,
  io: FileIO,
  observations?: FsObservationChannel,
  options: WriteHookOptions = {},
): () => void {
  const hooks = createWriteHooks(
    defaultWriteHookDeps((message) => warnVia(rootCtx, message), io, observations, options),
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
