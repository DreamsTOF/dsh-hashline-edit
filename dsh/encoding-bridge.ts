/**
 * Shared UTF-8 staging bridge for the core file-mutating tools.
 *
 * The hashline core (`createEditTool`, `executeUndoLastEdit`) reads and writes
 * through its own node:fs path and only speaks UTF-8: a legacy or UTF-16 file is
 * either refused (`E_LOSSY_TEXT`) or silently rewritten as UTF-8. The host keeps
 * the file's real encoding in `dsh/encoding.ts`; this module is the one place
 * that bridges the two, so `edit` and `undo_last_edit` cannot diverge:
 *
 *   1. `captureEncodingBridge` — before the core runs, stage the file as UTF-8
 *      (the decoded text, otherwise byte-for-byte unchanged) and keep the raw
 *      bytes to restore on failure.
 *   2. `finishEncodingBridge` — after the core writes its UTF-8 result, invert
 *      the recorded state over that text (BOM and line ending included) and
 *      re-record the version so a chained mutation can bridge again.
 *   3. `restoreEncodingBridge` — a refused mutation puts the captured bytes
 *      back, so an error never leaves the file's encoding changed.
 *
 * Both tools degrade the same way when a legacy code page cannot represent the
 * new text: the file stays UTF-8 and the model gets a warning (never silent
 * corruption). A composition without a usable `FileIO` byte seam keeps the
 * core's UTF-8 behavior — the bridge is optional wiring, not a hard dependency.
 *
 * @module dsh-hashline-edit/encoding-bridge
 */
import { reportDiagnostic } from "../src/diagnostics.js";
import { resolveTarget } from "../src/fs-write.js";
import { toCwd } from "../src/paths.js";
import type { FileIO } from "./contracts.js";
import {
  DEFAULT_ENCODING_CONFIG,
  decodeForOpen,
  encodeForSave,
  encodingStateFor,
  isUtf8Native,
  lossyDegradeWarning,
  recordEncodingState,
  versionOfStat,
  type EncodingState,
} from "./encoding.js";

/** One staged UTF-8 bridge: the bytes to restore on failure, the state to invert on success. */
export interface EncodingBridge {
  readonly absolutePath: string;
  readonly rawBytes: Uint8Array;
  readonly state: EncodingState;
}

/**
 * Whether the host supplied a usable byte seam. WHY check instead of trusting
 * the type: a minimal composition may pass a stub, and the bridge is optional
 * wiring — a missing seam keeps the core's UTF-8 behavior instead of breaking
 * every mutation.
 */
function hasByteSeam(io: FileIO): boolean {
  const candidate = io as Partial<FileIO>;
  return (
    typeof candidate.read === "function" &&
    typeof candidate.write === "function" &&
    typeof candidate.stat === "function"
  );
}

/** The version token an encoding state is gated on; an unreadable file yields no state. */
async function statVersion(
  io: FileIO,
  absolutePath: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  try {
    return versionOfStat(await io.stat(absolutePath, signal));
  } catch {
    return undefined;
  }
}

/**
 * Stage the target as UTF-8 for the core and remember the bytes to restore.
 *
 * Returns `undefined` (no bridge) when the composition lacks a byte seam, the
 * path is not a string, the encoding state is absent (fresh session, no prior
 * read — the host must not guess), or the recorded encoding is UTF-8-native
 * (the core strips and reattaches a UTF-8 BOM and restores line endings itself).
 */
export async function captureEncodingBridge(
  io: FileIO,
  file: unknown,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<EncodingBridge | undefined> {
  if (typeof file !== "string" || !hasByteSeam(io)) return undefined;
  const absolutePath = await resolveTarget(toCwd(file, cwd));
  const state = encodingStateFor(absolutePath, await statVersion(io, absolutePath, signal));
  if (state === undefined || isUtf8Native(state)) return undefined;
  const rawBytes = await io.read(absolutePath, signal);
  const decoded = decodeForOpen(rawBytes, DEFAULT_ENCODING_CONFIG, {
    encodingHint: state.encoding,
    displayPath: file,
  });
  try {
    await io.write(absolutePath, decoded.text);
  } catch (error) {
    // WHY: a staging write can truncate before it fails, so put the captured bytes back.
    await io.write(absolutePath, rawBytes).catch(() => undefined);
    throw error;
  }
  return { absolutePath, rawBytes, state };
}

/**
 * Invert the recorded encoding over the core's UTF-8 result. A legacy code page
 * that cannot represent the mutated text degrades to UTF-8 and says so.
 * @param label - operation name for diagnostics ("edit", "undo").
 */
export async function finishEncodingBridge(
  io: FileIO,
  bridge: EncodingBridge,
  label: string,
): Promise<string | undefined> {
  try {
    const written = new TextDecoder("utf-8", { fatal: true }).decode(
      await io.read(bridge.absolutePath),
    );
    const saved = encodeForSave(written, bridge.state);
    await io.write(bridge.absolutePath, saved.bytes);
    recordEncodingState(bridge.absolutePath, {
      ...saved.state,
      version: await statVersion(io, bridge.absolutePath, undefined),
    });
    return saved.degraded ? lossyDegradeWarning(bridge.state) : undefined;
  } catch (error) {
    reportDiagnostic(label, "Failed to restore the recorded file encoding:", error);
    return (
      `Warning: the file was written as UTF-8 because restoring the recorded ` +
      `${bridge.state.encoding} encoding failed. Re-read the file before the next edit.`
    );
  }
}

/**
 * Put the captured pre-mutation bytes back so a refused mutation leaves the
 * encoding untouched; best-effort, the caller rethrows the original refusal.
 * @param label - operation name for diagnostics ("edit", "undo").
 */
export async function restoreEncodingBridge(
  io: FileIO,
  bridge: EncodingBridge,
  label: string,
): Promise<void> {
  try {
    await io.write(bridge.absolutePath, bridge.rawBytes);
    recordEncodingState(bridge.absolutePath, {
      ...bridge.state,
      version: await statVersion(io, bridge.absolutePath, undefined),
    });
  } catch (error) {
    reportDiagnostic(label, "Failed to restore the pre-mutation file bytes:", error);
  }
}

/**
 * Capture every member of one mutation (a correlated cut's target and source
 * files), staging each recorded legacy/UTF-16 member as UTF-8. Members without a
 * recorded state or with a UTF-8-native state are skipped, so they keep the
 * core's UTF-8 behavior. Staging is all-or-nothing: a mid-list failure restores
 * the members already staged before rethrowing.
 * @param files - the mutation's member paths, in commit order.
 * @param label - operation name for diagnostics and rollback messages.
 */
export async function captureEncodingBridges(
  io: FileIO,
  files: readonly string[],
  cwd: string,
  signal: AbortSignal | undefined,
  label: string,
): Promise<EncodingBridge[]> {
  const seen = new Set<string>();
  const bridges: EncodingBridge[] = [];
  try {
    for (const file of files) {
      if (typeof file !== "string") continue;
      const absolutePath = await resolveTarget(toCwd(file, cwd));
      if (seen.has(absolutePath)) continue;
      seen.add(absolutePath);
      const bridge = await captureEncodingBridge(io, file, cwd, signal);
      if (bridge !== undefined) bridges.push(bridge);
    }
    return bridges;
  } catch (error) {
    await restoreEncodingBridges(io, bridges, label);
    throw error;
  }
}

/**
 * Invert the recorded encoding over each member's core-written UTF-8 result and
 * collect the model-facing warning of every lossy degradation.
 */
export async function finishEncodingBridges(
  io: FileIO,
  bridges: readonly EncodingBridge[],
  label: string,
): Promise<string[]> {
  const warnings: string[] = [];
  for (const bridge of bridges) {
    const warning = await finishEncodingBridge(io, bridge, label);
    if (warning !== undefined) warnings.push(warning);
  }
  return warnings;
}

/** Restore every captured member's pre-mutation bytes after a refusal (best-effort). */
export async function restoreEncodingBridges(
  io: FileIO,
  bridges: readonly EncodingBridge[],
  label: string,
): Promise<void> {
  for (const bridge of bridges) await restoreEncodingBridge(io, bridge, label);
}
