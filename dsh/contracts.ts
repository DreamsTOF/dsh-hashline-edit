/**
 * Shared host contracts for the dsh adapter.
 *
 * The `dsh/` tree is the DeepSeek Harness host layer over the host-agnostic
 * hashline core in `src/`. Every lane (host, read, apply-patch, platform) compiles
 * against this file; renaming or reshaping an export here is a cross-lane
 * breaking change.
 *
 * M5 boundary: {@link FileIO} stays the local `node:fs` seam for edits/undo,
 * while the read path additionally accepts a {@link CoreReadIo} bridge
 * (`coreIo`). A mounted `ctx.fs` supplies that port; without one it falls back
 * to the local adapter.
 * @module dsh-hashline-edit/contracts
 */
import type { StringValueSchemaSpec, ToolDefinition, ToolExecution } from "@deepseek-ai/dsh-tools";
import type { SandboxExecutionPolicy, SandboxMode } from "@deepseek-ai/dsh-sandbox";
import type { ToolMetrics } from "./metrics/instrument.js";
import type { CoreReadIo } from "../src/io-port.js";

/**
 * Execution facts shared by every hashline tool, resolved from a dsh
 * {@link ToolExecution} at the tool boundary.
 */
export interface ToolContext {
  /** Absolute directory that relative request paths resolve against (the live session directory). */
  readonly cwd: string;
  /** Session identity that keys served anchors; never empty. */
  readonly sessionKey: string;
  /** Caller cancellation, forwarded into every async file operation. */
  readonly signal: AbortSignal | undefined;
}

/** Metadata for one filesystem path, returned by {@link FileIO.stat}. */
export interface FileStat {
  /** The absolute path that was stat'ed. */
  readonly path: string;
  /** Platform inode identity when the host exposes one; absent for identity-less backends. */
  readonly ino?: number;
  /** Status-change time in epoch milliseconds; absent when the host cannot supply one. */
  readonly ctimeMs?: number;
  /** Size in bytes. */
  readonly size: number;
  /** Modification time as Unix epoch milliseconds. */
  readonly mtimeMs: number;
  /** POSIX-style mode bits as reported by the platform. */
  readonly mode: number;
  /** Whether the path is a regular file. */
  readonly isFile: boolean;
  /** Whether the path is a directory. */
  readonly isDirectory: boolean;
}

/**
 * Byte-oriented local filesystem seam used by the dsh host layer.
 *
 * Paths crossing this interface are absolute and already validated by
 * `dsh/fs.ts`: implementations may assume no null byte and no relative path.
 * Reads return raw bytes so a byte-level refusal stays possible without a second
 * decode step; callers that want text decode the bytes through
 * `src/file-content/detection.ts`'s `decodeUtf8Strict` (the host's one admission:
 * strict UTF-8, BOM stripped) or, for the anchor pipeline, through `decodeNormText`
 * (which is node:fs-bound today and therefore takes a path, not this interface).
 */
export interface FileIO {
  /** Read a whole regular file as raw bytes. */
  read(path: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Replace a whole file's contents with raw bytes (or UTF-8 text). */
  write(path: string, data: Uint8Array | string, signal?: AbortSignal): Promise<void>;
  /** Metadata for an existing path, or `undefined` when the path does not exist. */
  stat(path: string, signal?: AbortSignal): Promise<FileStat | undefined>;
  /** Direct child names of a directory, sorted lexicographically. */
  readdir(path: string, signal?: AbortSignal): Promise<string[]>;
  /**
   * Delete one regular file. A lifecycle delete targets a file; a directory at the same path is
   * a caller bug that must surface (never a recursive removal).
   */
  remove?(path: string, signal?: AbortSignal): Promise<void>;
  /** Rename one regular file. The destination must not exist and its parent is created first. */
  rename?(from: string, to: string, signal?: AbortSignal): Promise<void>;
  /** Create one directory and missing parents. */
  mkdir?(path: string, signal?: AbortSignal): Promise<void>;
}

/** The two sandbox-escalation arguments a mutating tool may carry. */
export interface SandboxArgs {
  /** The wider sandbox mode this operation needs, when retrying a denial. */
  sandbox_permissions?: string;
  /** One sentence explaining why the wider access is required. */
  justification?: string;
}

/**
 * The resolved sandbox posture of one mutating call.
 *
 * A discriminated union instead of `SandboxExecutionPolicy | undefined` so a
 * tool can never mistake "this composition has no confinement backend" for
 * "the policy resolver returned nothing".
 */
export type SandboxDecision =
  | { readonly kind: "unconfined" }
  | { readonly kind: "confined"; readonly policy: SandboxExecutionPolicy };

/**
 * Sandbox capability one toolset receives at agent-install time.
 *
 * M1 implements this in `dsh/sandbox.ts` (`FsSandboxController`), modeled on
 * the built-in `@deepseek-ai/dsh-tool-fs` controller: the same escalation
 * vocabulary, fail-closed approval sequence, and denial markers.
 */
export interface SandboxController {
  /** Escalation targets advertised when a confining backend is mounted; empty otherwise. */
  readonly escalationModes: readonly SandboxMode[];
  /**
   * The escalation schema fields to spread into a mutating tool's
   * `parameters`. Only call when {@link escalationModes} is non-empty; the
   * closed enum is advertised while the strict-wider check happens per call.
   */
  schemaFields(): {
    sandbox_permissions: StringValueSchemaSpec;
    justification: StringValueSchemaSpec;
  };
  /**
   * Resolve the per-call posture before touching the filesystem. Validates the
   * escalation argument pairing and resolves an approved wider retry through
   * the approval channel before anything executes.
   */
  resolve(toolName: string, args: SandboxArgs, exec: ToolExecution): Promise<SandboxDecision>;
  /**
   * Map a provider `FS_SANDBOX_DENIED` error onto the shared model-facing
   * denial marker plus escalation hint. Any other error passes through.
   */
  mapError(error: unknown, decision: SandboxDecision): unknown;
}

/**
 * The host observation channel one agent install publishes through.
 *
 * The host's observation policy fills its per-session state exclusively from
 * `fs/observed`, and that state is what lets a built-in `write` replace an
 * existing file. Shadowed `read`/`apply_patch` calls never touch the provider's own
 * write path, so without this channel a file this plugin served stays
 * "unobserved" and the built-in overwrite is refused forever.
 *
 * A mounted `ctx.fs` supplies the channel. Without one (`dsh/fs.ts`'s local
 * `node:fs` fallback, and every test double that drives the tools directly)
 * there is no channel at all: `FsTarget` and `FsVersion` are provider-owned
 * values a consumer must never manufacture, so a local-only composition
 * publishes nothing instead of publishing a fabricated identity.
 */
export interface FsObservationChannel {
  /**
   * Publish what a successful call observed or produced for one file.
   *
   * Reuses the version an in-flight `stat` already reported unless
   * {@link FsObserveOptions.fresh} is set, which re-stats; a write must pass
   * `fresh` because the pre-write version is stale by then. A target the
   * provider confirms missing is published as `{ kind: "absent" }`.
   *
   * Never throws and never fails the tool call: a provider round-trip or
   * listener failure is reported through the channel's diagnostic sink.
   * At most one observation per call and file is published.
   */
  publish(absolutePath: string, exec?: object, options?: FsObserveOptions): Promise<void>;
  /**
   * Dispatch `fs/write-intent` for a file this plugin is about to write, so
   * host listeners still see the change this plugin is making.
   *
   * The returned intent is deliberately not enforced: this plugin's mutations
   * go straight to `node:fs`, so the provider's guarded-write semantics (which
   * is where an intent is applied) do not run for them. A listener failure is
   * reported and the write proceeds — this dispatch is bookkeeping, not a
   * guard this plugin owns.
   */
  announceWrite(absolutePath: string, exec?: object, signal?: AbortSignal): Promise<void>;
}

/** Knobs for one {@link FsObservationChannel.publish} call. */
export interface FsObserveOptions {
  /** Re-stat through the provider instead of reusing the version this call already saw. */
  readonly fresh?: boolean | undefined;
  /** Caller cancellation, forwarded into the provider round-trip. */
  readonly signal?: AbortSignal | undefined;
}

/** Host services one tool factory receives at agent-install time. */
export interface ToolDependencies {
  /** Local filesystem seam; M1 is `dsh/fs.ts`'s node:fs implementation. */
  readonly io: FileIO;
  /** Per-call sandbox resolution for mutating tools. */
  readonly sandbox: SandboxController;
  /** Read-only IO bridge; absent keeps the legacy node:fs read path. */
  readonly coreIo?: CoreReadIo;
  /**
   * Host observation channel; absent without a mounted `ctx.fs`, where a
   * provider-owned target and version cannot be manufactured.
   */
  readonly observations?: FsObservationChannel;
  /** Optional telemetry recorder; undefined keeps the tool path emission-free. */
  readonly metrics?: ToolMetrics;
}

/**
 * The signature every module under `dsh/tools/` exports.
 *
 * `dsh/index.ts` builds one {@link ToolDependencies} per agent and calls these
 * factories at registration time. The fixed names are part of the lane
 * contract:
 * - `dsh/tools/read.ts` → `buildReadTool` (tool name `read`)
 * - `dsh/tools/apply-patch.ts` → `buildApplyPatchTool` (tool name `apply_patch`)
 * - `dsh/tools/undo.ts` → `buildUndoTool` (tool name `undo_last_edit`)
 */
export type ToolDefinitionFactory = (deps: ToolDependencies) => ToolDefinition;
