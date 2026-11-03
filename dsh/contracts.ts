/**
 * Shared host contracts for the dsh adapter.
 *
 * The `dsh/` tree is the DeepSeek Harness host layer over the host-agnostic
 * hashline core in `src/`. Every lane (host, read, edit, platform) compiles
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
 * Reads return raw bytes so the platform lane owns BOM sniffing and encoding
 * governance without a second decode step; callers that want text decode the
 * bytes through `src/file-content/loader.ts`'s `decodeNormText` (which is
 * node:fs-bound today and therefore takes a path, not this interface).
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

/** Host services one tool factory receives at agent-install time. */
export interface ToolDependencies {
  /** Local filesystem seam; M1 is `dsh/fs.ts`'s node:fs implementation. */
  readonly io: FileIO;
  /** Per-call sandbox resolution for mutating tools. */
  readonly sandbox: SandboxController;
  /** Read-only IO bridge; absent keeps the legacy node:fs read path. */
  readonly coreIo?: CoreReadIo;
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
 * - `dsh/tools/edit.ts` → `buildEditTool` (tool name `edit`)
 * - `dsh/tools/undo.ts` → `buildUndoTool` (tool name `undo_last_edit`)
 */
export type ToolDefinitionFactory = (deps: ToolDependencies) => ToolDefinition;
