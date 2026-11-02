/**
 * dsh host shim for the host-neutral utilities the upstream core imports from
 * `@earendil-works/pi-coding-agent`.
 *
 * WHY: the dsh bundle must not ship the pi agent package. Three reachable core modules
 * import utilities from it that have nothing to do with pi's agent runtime:
 * `src/file-content/preview.ts` and `src/file-content/served-header.ts` use
 * `formatSize` / `truncateHead` / `DEFAULT_MAX_LINES` / `DEFAULT_MAX_BYTES` to render
 * read pages, and `src/mutation-queue.ts` uses `withFileMutationQueue` to serialize
 * same-file mutations for the cut transaction and its correlated undo. This module
 * ports exactly that surface from `@earendil-works/pi-coding-agent@0.84.4`
 * (`dist/core/tools/truncate.js` and `dist/core/tools/file-mutation-queue.js`, MIT).
 *
 * `scripts/build-dsh.mjs` aliases the package to this file for the esbuild bundle and
 * `tsconfig.dsh.json` maps it through `paths` for the build typecheck. The shim exports
 * only the surface above, so a new pi import in the dsh graph fails the build instead
 * of silently pulling the pi package back in.
 * @module dsh-hashline-edit/host-compat
 */
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

/** Retained line budget, matching pi's `DEFAULT_MAX_LINES`. */
export const DEFAULT_MAX_LINES = 2000;

/** Retained byte budget, matching pi's `DEFAULT_MAX_BYTES` (50KB). */
export const DEFAULT_MAX_BYTES = 50 * 1024;

/** The truncation report the core's read page renders. */
export interface TruncationResult {
  /** The truncated content. */
  content: string;
  /** Whether truncation occurred. */
  truncated: boolean;
  /** Which limit was hit: `"lines"`, `"bytes"`, or `null` when nothing was cut. */
  truncatedBy: "lines" | "bytes" | null;
  /** Total number of lines in the original content. */
  totalLines: number;
  /** Total number of bytes in the original content. */
  totalBytes: number;
  /** Number of complete lines in the truncated output. */
  outputLines: number;
  /** Number of bytes in the truncated output. */
  outputBytes: number;
  /** Whether the last line was partially truncated (tail truncation only). */
  lastLinePartial: boolean;
  /** Whether the first line exceeded the byte limit (head truncation only). */
  firstLineExceedsLimit: boolean;
  /** The line limit that was applied. */
  maxLines: number;
  /** The byte limit that was applied. */
  maxBytes: number;
}

/** The two independent limits a truncation call applies. */
export interface TruncationOptions {
  /** Maximum number of lines; defaults to {@link DEFAULT_MAX_LINES}. */
  maxLines?: number;
  /** Maximum number of bytes; defaults to {@link DEFAULT_MAX_BYTES}. */
  maxBytes?: number;
}

/**
 * Minimal structural stand-in for pi's extension-registry type.
 *
 * WHY: `src/edit-undo.ts` keeps the pi registration (and its `ExtensionAPI` type) next to the
 * host-agnostic use case the dsh undo tool calls. The dsh build resolves the pi package to this
 * shim and never invokes that registration, so the build typecheck needs only the single method
 * the registration calls; the root tsconfig still checks the registration against the real pi API.
 */
export interface ExtensionAPI {
  /**
   * Register one pi tool definition. The argument is intentionally structural and loose: the dsh
   * program only needs the registration to compile, never to execute, and the loose `execute`
   * signature keeps the pi adapter's untyped callback out of the dsh build's implicit-any checks.
   */
  registerTool(definition: { execute: (...args: any[]) => unknown; [key: string]: unknown }): void;
}

/** Split content into lines for counting, dropping the empty tail of a trailing newline. */
function splitLinesForCounting(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (content.endsWith("\n")) lines.pop();
  return lines;
}

/**
 * Format bytes as a human-readable size (`512B`, `1.5KB`, `2.0MB`).
 * @param bytes - the byte count to render.
 * @returns the pi-compatible size label.
 */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * Truncate content from the head (keep the first N lines / bytes).
 *
 * WHY: the read page's oversize and truncation warnings must agree with the pi
 * implementation the rest of the contract was written against, so this is a
 * faithful port including its two edge rules: complete lines only, and an
 * over-long first line yields empty content with `firstLineExceedsLimit`.
 * @param content - the text to truncate.
 * @param options - the line and byte limits.
 * @returns the truncation report.
 */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const totalBytes = Buffer.byteLength(content, "utf-8");
  const lines = splitLinesForCounting(content);
  const totalLines = lines.length;

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines,
      maxBytes,
    };
  }

  const firstLineBytes = Buffer.byteLength(lines[0] ?? "", "utf-8");
  if (firstLineBytes > maxBytes) {
    return {
      content: "",
      truncated: true,
      truncatedBy: "bytes",
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0,
      lastLinePartial: false,
      firstLineExceedsLimit: true,
      maxLines,
      maxBytes,
    };
  }

  const outputLinesArr: string[] = [];
  let outputBytesCount = 0;
  let truncatedBy: "lines" | "bytes" = "lines";
  for (let index = 0; index < lines.length && index < maxLines; index += 1) {
    const line = lines[index] ?? "";
    const lineBytes = Buffer.byteLength(line, "utf-8") + (index > 0 ? 1 : 0);
    if (outputBytesCount + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    outputLinesArr.push(line);
    outputBytesCount += lineBytes;
  }
  if (outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
    truncatedBy = "lines";
  }

  const outputContent = outputLinesArr.join("\n");
  return {
    content: outputContent,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: outputLinesArr.length,
    outputBytes: Buffer.byteLength(outputContent, "utf-8"),
    lastLinePartial: false,
    firstLineExceedsLimit: false,
    maxLines,
    maxBytes,
  };
}

/** The per-path queue tails; an entry exists only while a mutation holds or awaits it. */
const fileMutationQueues = new Map<string, Promise<void>>();

/** WHY: queue registration itself must be serialized so two callers cannot adopt the same tail. */
let registrationQueue: Promise<void> = Promise.resolve();

/** Whether a realpath failure means "no such path" (the queue then keys by the resolved path). */
function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

/** Key a mutation by the canonical path, falling back to the resolved path for missing files. */
async function getMutationQueueKey(filePath: string): Promise<string> {
  const resolvedPath = resolve(filePath);
  try {
    return await realpath(resolvedPath);
  } catch (error) {
    if (isMissingPathError(error)) return resolvedPath;
    throw error;
  }
}

/**
 * Serialize file mutation operations that target the same file; different files still run
 * in parallel. A faithful port of pi's queue so the core's cut transaction keeps its
 * lock ordering guarantees under the dsh host.
 * @param filePath - the file the mutation targets.
 * @param run - the critical section to run once the path is free.
 * @returns the critical section's result.
 */
export async function withFileMutationQueue<T>(
  filePath: string,
  run: () => Promise<T>,
): Promise<T> {
  const registration = registrationQueue.then(async () => {
    const key = await getMutationQueueKey(filePath);
    const currentQueue = fileMutationQueues.get(key) ?? Promise.resolve();
    let releaseNext: () => void = () => {};
    const nextQueue = new Promise<void>((resolveQueue) => {
      releaseNext = resolveQueue;
    });
    const chainedQueue = currentQueue.then(() => nextQueue);
    fileMutationQueues.set(key, chainedQueue);
    return { key, currentQueue, chainedQueue, releaseNext };
  });
  registrationQueue = registration.then(
    () => undefined,
    () => undefined,
  );

  const { key, currentQueue, chainedQueue, releaseNext } = await registration;
  await currentQueue;
  try {
    return await run();
  } finally {
    releaseNext();
    if (fileMutationQueues.get(key) === chainedQueue) fileMutationQueues.delete(key);
  }
}
