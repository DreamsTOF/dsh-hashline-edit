/**
 * Rendering for the `rg` tool: the model-facing match text and the search-card
 * projection a UI renders.
 *
 * WHY the same caps the grep view enforces: this tool's canonical value carries EVERY parsed match
 * (so the shell/grep view can prove and serve all of them), while the text a model reads is capped
 * exactly like the host grep's — at most {@link GREP_INLINE_MAX_MATCHES} matches and a bounded
 * per-line preview. A result over the cap is reported as a count, never silently shortened.
 *
 * WHY `presentationMeta` at all: the canonical value never crosses the wire — only the rendered
 * text and this metadata do — so the structured by-file shape a search card renders rides here,
 * bounded to a payload small enough to persist in the session log beside every result.
 *
 * @module dsh-hashline-edit/rg/view
 */
import type { SearchFileMatches, SearchResultView } from "@deepseek-ai/dsh-tools";

import { GREP_INLINE_MAX_MATCHES } from "../shell-view.js";
import type { RgMatch } from "./command.js";

/** Default cap in bytes on one matched-line preview in the model-facing text. */
const GREP_MAX_LINE_BYTES = 2_000;

/**
 * Default cap in bytes on one serialized search-card metadata payload. The inline match cap bounds
 * the COUNT; many long lines could still serialize to hundreds of kilobytes, and this metadata is
 * persisted with the session log and re-sent on every request.
 */
const GREP_META_MAX_BYTES = 65_536;

/** One match page after the inline cap was applied. */
interface RetainedMatches {
  /** The matches kept inline, in output order. */
  readonly items: readonly RgMatch[];
  /** Every match the search found, before the cap. */
  readonly seen: number;
  /** Whether the cap dropped any match. */
  readonly truncated: boolean;
}

/** `match` / `matches` for a count. */
function matchNoun(count: number): string {
  return count === 1 ? "match" : "matches";
}

/**
 * Cut one matched line at a byte budget without splitting a UTF-8 code point.
 *
 * WHY a byte budget and not a character count: the cap exists to bound what a very long
 * minified/generated line costs the model, and the cut must never emit a broken code point.
 */
export function previewLine(line: string, maxBytes: number = GREP_MAX_LINE_BYTES): string {
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  let used = 0;
  let cut = "";
  for (const character of line) {
    const size = Buffer.byteLength(character, "utf8");
    if (used + size > maxBytes) break;
    used += size;
    cut += character;
  }
  return cut + "…";
}

/** Apply the inline match cap: the first `maxMatches` matches, plus what the search really found. */
export function retainMatches(
  matches: readonly RgMatch[],
  maxMatches: number = GREP_INLINE_MAX_MATCHES,
): RetainedMatches {
  const items = matches.slice(0, maxMatches);
  return { items, seen: matches.length, truncated: matches.length > items.length };
}

/** Group matches by file (first-seen order) with previewed lines. */
function groupByFile(matches: readonly RgMatch[]): SearchFileMatches[] {
  const byFile = new Map<string, { lineNumber: number; line: string }[]>();
  for (const match of matches) {
    const entry = { lineNumber: match.lineNumber, line: previewLine(match.line) };
    const group = byFile.get(match.path);
    if (group !== undefined) group.push(entry);
    else byFile.set(match.path, [entry]);
  }
  return Array.from(byFile, ([path, fileMatches]) => ({ path, matches: fileMatches }));
}

/**
 * The model-facing `rg` text: a found-count header, the retained matches grouped by file, then —
 * when the result was capped — a footer naming how many matches were not shown. A zero-match search
 * reads `No matches found`, the text the host grep uses for the same state.
 *
 * @param matches - every match the search found, in output order.
 * @returns the model-facing text.
 */
export function formatRgText(matches: readonly RgMatch[]): string {
  const retained = retainMatches(matches);
  if (retained.seen === 0) return "No matches found";
  const header = retained.truncated
    ? "Found " + retained.items.length + " of " + retained.seen + " matches"
    : "Found " + retained.seen + " " + matchNoun(retained.seen);
  const blocks = groupByFile(retained.items).map((group) =>
    [
      group.path,
      group.matches.map((match) => "Line " + match.lineNumber + ": " + match.line).join("\n"),
    ].join("\n"),
  );
  const omitted = retained.seen - retained.items.length;
  const footer =
    omitted === 0
      ? ""
      : "\n\n(" +
        omitted +
        " more " +
        matchNoun(omitted) +
        (omitted === 1 ? " was" : " were") +
        " not shown; narrow the pattern, path, or include.)";
  return header + "\n\n" + blocks.join("\n\n") + footer;
}

/**
 * The private `tool/result` metadata payload: the capped, structured search result a search card
 * renders on the live and replayed paths alike. `failed` marks a result that carries guidance
 * instead of a search (no `rg`, a rejected pattern, the deadline), so a caller never presents it as
 * an empty result; it is omitted for a real zero-match search.
 */
export type RgSearchMeta = {
  shape: "matches";
  files: { path: string; matches: { lineNumber: number; line: string }[] }[];
  truncated: boolean;
  total: number;
  failed?: true;
};

/** The serialized UTF-8 byte size of one meta payload (the size persisted and re-sent). */
function metaBytes(meta: RgSearchMeta): number {
  return Buffer.byteLength(JSON.stringify(meta), "utf8");
}

/**
 * Drop trailing file groups until the serialized metadata fits `maxMetaBytes`, marking the result
 * truncated when anything was dropped. `total` is preserved (it counts what the search found, not
 * what the card retains), and a single group too large to fit on its own is kept — the invariant is
 * a bounded payload wherever droppable, never an empty card that hides a real result.
 */
function capMetaBytes(meta: RgSearchMeta, maxMetaBytes: number): RgSearchMeta {
  if (metaBytes(meta) <= maxMetaBytes) return meta;
  const files = [...meta.files];
  while (files.length > 1 && metaBytes({ ...meta, files, truncated: true }) > maxMetaBytes)
    files.pop();
  return { ...meta, files, truncated: true };
}

/**
 * Project the retained matches into {@link RgSearchMeta} for the search card.
 *
 * @param matches - every match the search found, in output order.
 * @param failed - whether the call carried guidance instead of a search result.
 * @returns the byte-bounded metadata.
 */
export function rgMeta(matches: readonly RgMatch[], failed = false): RgSearchMeta {
  const retained = retainMatches(matches);
  const meta: RgSearchMeta = {
    shape: "matches",
    files: groupByFile(retained.items),
    truncated: retained.truncated,
    total: retained.seen,
    ...(failed ? { failed: true as const } : {}),
  };
  return capMetaBytes(meta, GREP_META_MAX_BYTES);
}

/** Whether `value` is a valid `{ path, matches[] }` group (defensive narrowing from opaque meta). */
function isFileMatches(value: unknown): value is SearchFileMatches {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { path, matches } = value as Record<string, unknown>;
  if (typeof path !== "string" || !Array.isArray(matches)) return false;
  return matches.every((match) => {
    if (typeof match !== "object" || match === null || Array.isArray(match)) return false;
    const { lineNumber, line } = match as Record<string, unknown>;
    return typeof lineNumber === "number" && typeof line === "string";
  });
}

/**
 * Narrow opaque live or replayed result metadata back to a search card. Malformed metadata, or a
 * result that carried guidance instead of a search, returns `undefined` so the caller keeps the
 * generic card instead of rendering a wrong one.
 *
 * @param meta - the metadata this tool projected through `output.presentationMeta`.
 * @returns the search view, or `undefined` for the generic fallback.
 */
export function searchViewFromMeta(meta: unknown): SearchResultView | undefined {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return undefined;
  const record = meta as Record<string, unknown>;
  if (record.shape !== "matches" || record.failed === true) return undefined;
  const { files, truncated, total } = record;
  if (!Array.isArray(files) || !files.every(isFileMatches)) return undefined;
  if (typeof truncated !== "boolean" || typeof total !== "number") return undefined;
  return { card: "search", shape: "matches", files, truncated, total };
}
