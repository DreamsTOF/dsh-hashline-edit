/**
 * The shared dsh output contract for the hashline tools.
 *
 * Both tools return the upstream pi tool result envelope unchanged: the model-facing `content`
 * blocks and the structured `details` payload (`EditDetails`: diff, served rows, content hash,
 * metrics). dsh requires every tool to declare a canonical output value and a pure renderer, so
 * this module owns that declaration once:
 *
 * - the canonical value IS `{ content, details }`, so no projection loses fields;
 * - `render` is the identity on `content`, which keeps the model-facing text byte-identical to the
 *   upstream tool result;
 * - `details` stays available to nested (`run_code`) callers as structured data; the UI projection
 *   rides `presentationMeta`, which is persisted beside the result and never reshapes the value.
 *
 * The presentation projection exists because the two consumers read different things: a host-local
 * presenter consumes `presentCall`/`presentResult` directly, while the built-in Web Client derives
 * its card props from persisted metadata — the same split the preset's own `write`/`edit` declare
 * in their `output.presentationMeta`, which projects the applied hunks. Ours projects the annotated
 * diff the tool already rendered, because that is the only before/after artifact the upstream
 * envelope carries at this seam.
 *
 * @module dsh-hashline-edit/tools/output
 */
import type {
  DiffResultView,
  FileDiff,
  InferValue,
  ToolOutputDefinition,
  ValueSchemaSpec,
} from "@deepseek-ai/dsh-tools";

import { HASH_LEN } from "../../src/hashline/alphabet.js";

/** One model-facing text block; the upstream tools emit nothing else today. */
export interface TextContentBlock {
  type: "text";
  text: string;
}

/** The upstream pi tool result envelope, before validation against the output schema. */
export interface ToolResultValue {
  content: TextContentBlock[];
  isError?: boolean;
  details: unknown;
}

/** The canonical value dsh validates: the upstream envelope with JSON-serializable details. */
const TOOL_RESULT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    content: { type: "array", required: true, items: { type: "json" } },
    details: { type: "json", required: true },
  },
} as const satisfies ValueSchemaSpec;

/** The inferred canonical value type of {@link TOOL_RESULT_SCHEMA}. */
export type ToolResultOutput = InferValue<typeof TOOL_RESULT_SCHEMA>;

/**
 * The durable presentation payload both mutation tools project: the applied hunks a diff card
 * renders. `path` is the model-facing path the call named (a UI bridge relativizes it); a hunk
 * carries `oldText: null` for a pure insertion, exactly like the preset's own `computeHunkDiffs`.
 */
export interface HashlineResultMeta {
  path?: string;
  diffs: FileDiff[];
}

/**
 * One row of the annotated diff projection: a ` `/`+`/`-` marker, the anchor, the `│`
 * separator, then the line. A marker row — ` ... [N lines untouched] ...`, ` - ... [N lines
 * deleted] ...` — carries no `│`, so it ends a hunk instead of joining one.
 */
const DIFF_ROW = new RegExp(`^([ +-]).{${HASH_LEN}}│(.*)$`, "u");

/** The `--- <path> ---` header the multi-file projection puts above each file's own diff. */
const DIFF_FILE_HEADER = /^--- (.+) ---$/u;

/**
 * WHY these caps: `presentationMeta` is persisted in the session log beside every result, so it
 * must stay small — the preset's own read caps the lines it carries for the same reason. A hunk
 * beyond the budget is dropped whole rather than truncated mid-hunk, so a card never shows part of
 * an edit as if it were all of it; the model-facing text keeps the complete projection either way,
 * and a dropped hunks list degrades to the generic card rather than to a wrong one.
 */
const MAX_META_HUNKS = 24;
const MAX_META_CHARS = 8_192;
const MAX_HUNK_CHARS = 2_048;

/** Registry-ready output declaration shared by `edit` and `undo_last_edit`. */
export const HASHLINE_RESULT_OUTPUT = {
  schema: TOOL_RESULT_SCHEMA,
  render: (_args: unknown, value: ToolResultOutput) =>
    value.content as unknown as TextContentBlock[],
  // SAFETY: the projected payload is built from strings, arrays and nulls only, so it is lossless
  // SAFETY: JSON by construction; the registry re-snapshots it (`snapshotProjection`) before it is
  // SAFETY: persisted, so a payload that ever stopped being JSON would fail there, not pass quietly.
  presentationMeta: ((args: unknown, value: ToolResultOutput) =>
    presentationMetaFor(args, value)) as unknown as NonNullable<
    ToolOutputDefinition["presentationMeta"]
  >,
} as const;

/** Whether a value is a plain record, the only shape the projection reads fields off. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Cut one hunk side at the character budget, naming the cut so no reader takes it for the end. */
function capHunkSide(side: string): string {
  return side.length <= MAX_HUNK_CHARS ? side : `${side.slice(0, MAX_HUNK_CHARS)}\n… (truncated)`;
}

/** Keep the hunks that fit the metadata budget, in file order; drop the rest whole. */
function capHunks(hunks: FileDiff[]): FileDiff[] {
  const capped: FileDiff[] = [];
  let used = 0;
  for (const hunk of hunks.slice(0, MAX_META_HUNKS)) {
    const kept: FileDiff = {
      path: hunk.path,
      oldText: hunk.oldText === null ? null : capHunkSide(hunk.oldText),
      newText: capHunkSide(hunk.newText),
    };
    const size = JSON.stringify(kept).length;
    if (used + size > MAX_META_CHARS) break;
    used += size;
    capped.push(kept);
  }
  return capped;
}

/**
 * Turn the annotated diff text into the hunks a diff card renders: one `FileDiff` per contiguous
 * run of rows between two markers, `oldText: null` for a pure insertion, dropped when a run carries
 * no change at all (the projection already collapses context-only gaps into markers).
 *
 * WHY parse the rendered projection instead of recomputing a diff: `details.diff` is the one
 * before/after artifact the upstream envelope carries, it is the exact text the model saw, and the
 * pre-image it was rendered from is not kept at this seam.
 *
 * @param diff - the annotated projection (`diff` of the tool's `details`).
 * @param fallbackPath - the path stamped when the projection carries no section header.
 * @returns the hunks, in file order; empty for a projection with no change.
 */
function hunksFromAnnotatedDiff(diff: string, fallbackPath: string): FileDiff[] {
  const hunks: FileDiff[] = [];
  let path = fallbackPath;
  let oldLines: string[] = [];
  let newLines: string[] = [];
  const flush = (): void => {
    // WHY: a run between two markers can carry no change at all (a collapsed gap), and an empty
    // WHY: run would otherwise project as a nonsense hunk.
    if (oldLines.length === 0 && newLines.length === 0) return;
    const oldText = oldLines.length > 0 ? oldLines.join("\n") : null;
    const newText = newLines.join("\n");
    oldLines = [];
    newLines = [];
    if (oldText === newText) return;
    hunks.push({ path, oldText, newText });
  };
  for (const line of diff.split("\n")) {
    const header = DIFF_FILE_HEADER.exec(line);
    if (header !== null) {
      flush();
      path = header[1]!.trim();
      continue;
    }
    const row = DIFF_ROW.exec(line);
    if (row === null) {
      flush();
      continue;
    }
    if (row[1] !== "+") oldLines.push(row[2]!);
    if (row[1] !== "-") newLines.push(row[2]!);
  }
  flush();
  return hunks;
}

/**
 * The model-facing path the call named, for a result whose `details` carries none — the batch
 * response keeps the path in the tool's own arguments, not in the envelope.
 * @param args - the call's validated arguments.
 * @returns the path, or `undefined` when the call named none.
 */
function callPathOf(args: unknown): string | undefined {
  const record = (args ?? {}) as { path?: unknown; file?: unknown };
  const path = record.path ?? record.file;
  return typeof path === "string" && path !== "" ? path : undefined;
}

/** The metadata every hashline mutation projects: the call's path plus its capped applied hunks. */
function presentationMetaFor(args: unknown, value: ToolResultOutput): HashlineResultMeta {
  const details = isRecord(value.details) ? value.details : {};
  const detailPath =
    typeof details.path === "string" && details.path !== "" ? details.path : undefined;
  const path = detailPath ?? callPathOf(args);
  const diff = typeof details.diff === "string" ? details.diff : "";
  return {
    ...(path === undefined ? {} : { path }),
    diffs: diff === "" ? [] : capHunks(hunksFromAnnotatedDiff(diff, path ?? "")),
  };
}

/**
 * Narrow persisted metadata back to hunks for `presentResult`, applying the same shape gate the
 * built-in Web Client applies: a malformed payload is absent, never half-rendered.
 * @param meta - the durable metadata projected by {@link HASHLINE_RESULT_OUTPUT}.
 * @returns the hunks, or `undefined` when the payload is not usable.
 */
function hunksFromMeta(meta: unknown): FileDiff[] | undefined {
  if (!isRecord(meta)) return undefined;
  const diffs = meta.diffs;
  if (!Array.isArray(diffs)) return undefined;
  const hunks: FileDiff[] = [];
  for (const hunk of diffs) {
    if (!isRecord(hunk)) return undefined;
    const { path, oldText, newText } = hunk;
    if (typeof path !== "string") return undefined;
    if (oldText !== null && typeof oldText !== "string") return undefined;
    if (typeof newText !== "string") return undefined;
    hunks.push({ path, oldText, newText });
  }
  return hunks;
}

/**
 * The completed state of a mutation call as one diff card, or `undefined` when the call failed or
 * applied nothing — the presenter then keeps the pending card, exactly like the preset's `edit`.
 * @param title - the card header, e.g. `Edit src/a.ts`.
 * @param result - the completed outcome handed to `presentResult`.
 * @returns the diff result view, or `undefined` for the generic path.
 */
export function diffResultView(
  title: string,
  result: { readonly isError: boolean; readonly meta?: unknown },
): DiffResultView | undefined {
  if (result.isError) return undefined;
  const diffs = hunksFromMeta(result.meta);
  if (diffs === undefined || diffs.length === 0) return undefined;
  return { card: "diff", title, diffs };
}

/**
 * Present the upstream envelope as the declared canonical value.
 *
 * SAFETY: the upstream seam types `details` as `unknown` because pi tool results are untyped data,
 * but every hashline details payload is the JSON-serializable `EditDetails` contract (diff rows,
 * served rows, metrics) and the registry validates the value against {@link TOOL_RESULT_SCHEMA}
 * before a model or presenter sees it. This is the single cast that crosses the untyped seam.
 * @param result - the envelope returned by an upstream tool use case.
 * @returns the same object, typed as the declared output.
 */
export function toCanonicalValue(result: ToolResultValue): ToolResultOutput {
  return result as unknown as ToolResultOutput;
}

/**
 * Append one model-facing warning to a settled result.
 *
 * The warning reaches both channels the envelope already exposes: the text the model reads and the
 * `warnings` array a presenter and the metrics recorder inspect. Every other byte is preserved.
 * @param result - the canonical value a tool is about to return.
 * @param warning - the line to append, or undefined to return the result untouched.
 * @returns the same result when no warning applies; a copy carrying the warning otherwise.
 */
export function withWarning(
  result: ToolResultOutput,
  warning: string | undefined,
): ToolResultOutput {
  if (warning === undefined) return result;
  const details = (
    typeof result.details === "object" && result.details !== null ? result.details : {}
  ) as { warnings?: unknown };
  const existing = Array.isArray(details.warnings)
    ? details.warnings.filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    ...result,
    content: result.content.map((block) => {
      const text = block as { type?: unknown; text?: unknown };
      return text.type === "text" && typeof text.text === "string"
        ? { type: "text", text: `${text.text}\n\n${warning}` }
        : block;
    }),
    details: { ...details, warnings: [...existing, warning] },
  };
}
