/**
 * The folded read mode: a large file's structural skeleton instead of every line.
 *
 * One output row per retained syntax item, in file order, showing the item's own verbatim opening
 * line and the item's range anchors — `HASH│line` for a single-line item, `HASH1..HASH2│line` for a
 * multi-line one — so a whole item is one anchored range a following edit can replace or delete
 * without ever finding its closing brace. A run of lines that belongs to no retained item becomes
 * ONE elided-gap row carrying the run's own first..last anchors and its exact line count, so the
 * model can see what it did not see.
 *
 * WHY the rows reuse the served seam: both anchors of a range row must be the real served anchors of
 * the item's first and last line, leased to this session, or the range edit this mode exists for
 * fails with `E_UNKNOWN_ANCHOR`. This module owns the layout; the caller serves the lines through
 * the read tool's own serve path and hands back each line's anchor and text.
 *
 * Fail open: a file with no grammar, an unparsable tree or an unanchorable skeleton is not an error.
 * The caller renders the exact served page with one note row instead — never a guessed row.
 *
 * @module dsh-hashline-edit/tools/read-folded
 */
import {
  admitReadRequest,
  type AdmittedRequest,
  type RawReadParams,
} from "../../src/file-content/admission.js";
import { formatPageHeader } from "../../src/file-content/served-header.js";
import { DomainError } from "../../src/domain-errors.js";
import { HASH_SEP } from "../../src/hashline/hash-identity.js";
import type { SkeletonItem, SpanDecline } from "../../src/read-expansion/span-expansion.js";

/** The nesting a folded read keeps when the caller names none: top-level items only. */
const DEFAULT_FOLD_DEPTH = 1;

/** The deepest nesting a folded read walks; a deeper file still folds at this level. */
const MAX_FOLD_DEPTH = 3;

/** The page label every folded page carries, beside the shared `Auto-read: ` / `Bash view: ` grammar. */
const FOLDED_VIEW_LABEL = "Folded view";

/** One anchored line the caller served for this page. */
interface FoldedLine {
  /** 1-based line number the anchor addresses. */
  readonly line: number;
  /** The line's served anchor. */
  readonly hash: string;
  /** The line's decoded text, without the anchor prefix. */
  readonly text: string;
}

/**
 * Serves exactly these 1-based lines and returns each one's anchor and text. Structurally the read
 * tool's own served-row shape, redeclared here so the layout module does not import the tool that
 * imports it.
 */
type FoldedServe = (lineNumbers: readonly number[]) => Promise<readonly FoldedLine[]>;

/** One output region of the folded page: a retained item's span, or a run of elided lines. */
interface FoldSegment {
  readonly kind: "item" | "gap";
  /** 1-based first line of the region. */
  readonly startLine: number;
  /** 1-based last line of the region. */
  readonly endLine: number;
}

/** A folded read's admitted payload: the plain request under it, and the depth it reveals. */
export interface FoldedRead {
  readonly request: AdmittedRequest;
  readonly foldDepth: number;
}

/** Everything one folded page needs from the read it belongs to. */
export interface FoldedPageInput {
  /** The file as the caller named it; the page header labels it with this spelling. */
  readonly file: string;
  /** The file's total visible lines — never the retained count. */
  readonly totalLines: number;
  readonly foldDepth: number;
  readonly items: readonly SkeletonItem[];
  readonly serve: FoldedServe;
}

/** The rendered skeleton text: the page header followed by one row per region. */
export interface FoldedPage {
  readonly text: string;
}

/** Why a folded read fell open to the served page. */
export type FoldedUnavailable =
  | SpanDecline["refusal"]
  | "provider_error"
  | "unanchored"
  | "empty_file"
  | "native_format";

function badPayload(message: string): DomainError {
  return new DomainError("E_BAD_PAYLOAD", { message });
}

/**
 * Admits `mode: "folded"`: the depth it reveals, plus the plain request underneath it.
 *
 * WHY it strips the folded fields before handing the rest to the shared admission: the folded page
 * never reaches `prepareFile` (whose render mode is `served`/`verbatim`), so the fields that shape
 * a window page are refused here rather than silently ignored — a folded read always covers the
 * whole file. An out-of-range depth and a depth without the mode both fail closed.
 *
 * @param params - the raw tool payload.
 * @returns the folded admission, or `undefined` when the payload is not a folded read.
 */
export function admitFoldedRequest(params: RawReadParams): FoldedRead | undefined {
  if (params.mode !== "folded") {
    if (params.foldDepth === undefined) return undefined;
    throw badPayload(
      'Read request field "foldDepth" is only valid together with "mode": "folded".',
    );
  }
  const foldDepth = admitFoldDepth(params.foldDepth);
  const rest: RawReadParams = {};
  for (const [key, value] of Object.entries(params)) {
    // WHY: the two folded fields are consumed here; everything else keeps the shared admission's
    // WHY: refusals (a bad path, a malformed window, the window cap) exactly as a served read.
    if (key === "mode" || key === "foldDepth") continue;
    rest[key] = value;
  }
  const request = admitReadRequest(rest);
  if (request.windows !== undefined) {
    throw badPayload(
      'A "mode": "folded" read always covers the whole file; drop "offset", "limit" and "windows".',
    );
  }
  return { request, foldDepth };
}

/**
 * The nesting depth a folded read reveals: 1 keeps top-level items, each value reaches one level
 * deeper. Absent takes {@link DEFAULT_FOLD_DEPTH}; a non-integer or out-of-range value fails closed.
 */
function admitFoldDepth(value: unknown): number {
  if (value === undefined) return DEFAULT_FOLD_DEPTH;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_FOLD_DEPTH
  ) {
    throw badPayload(
      `Read request field "foldDepth" must be an integer from 1 to ${MAX_FOLD_DEPTH}; it sets how deeply a folded read reveals nested items.`,
    );
  }
  return value;
}

/**
 * Lay a file's items out as output regions: the retained items, plus one gap per contiguous run of
 * lines no retained item covers.
 *
 * A nested item's span sits inside its parent's, and the parent's row already names that span, so
 * only a line at or past the cursor opens a gap — never the interior of an item that is already
 * retained. Every line of the file lands in exactly one region.
 *
 * @param items - the grammar's items, in file order.
 * @param totalLines - the file's total visible lines.
 * @param foldDepth - the deepest nesting level to retain.
 * @returns the regions, in file order.
 */
function foldSegments(
  items: readonly SkeletonItem[],
  totalLines: number,
  foldDepth: number,
): FoldSegment[] {
  const kept = items
    .filter(
      (item) =>
        item.depth <= foldDepth &&
        item.startLine >= 1 &&
        item.endLine <= totalLines &&
        item.startLine <= item.endLine,
    )
    .sort((left, right) => left.startLine - right.startLine || right.endLine - left.endLine);
  const segments: FoldSegment[] = [];
  let next = 1;
  for (const item of kept) {
    if (item.startLine > next) {
      segments.push({ kind: "gap", startLine: next, endLine: item.startLine - 1 });
    }
    segments.push({ kind: "item", startLine: item.startLine, endLine: item.endLine });
    next = Math.max(next, item.endLine + 1);
  }
  if (next <= totalLines) segments.push({ kind: "gap", startLine: next, endLine: totalLines });
  return segments;
}

/**
 * The lines a folded page must serve: every region's first and last line, which are exactly the
 * anchors a row shows. WHY the edges only: a range row authorizes an edit between its two anchors,
 * and an interior line nobody was shown must not be leased as if it had been.
 */
function foldedLineNumbers(segments: readonly FoldSegment[]): number[] {
  const lines: number[] = [];
  for (const segment of segments) {
    lines.push(segment.startLine);
    if (segment.endLine !== segment.startLine) lines.push(segment.endLine);
  }
  return lines;
}

/** The elided-gap row's content: an exact count, so a folded page never hides how much it hid. */
function gapContent(count: number): string {
  return `… (${count} ${count === 1 ? "line" : "lines"}) …`;
}

/**
 * The header's label: the item count and the number of lines whose content the page elided, so the
 * model can size the elision against the file's own total in the same bracket.
 */
function foldedLabel(itemCount: number, elided: number): string {
  const items = `${itemCount} ${itemCount === 1 ? "item" : "items"}`;
  const lines = `${elided} ${elided === 1 ? "line" : "lines"} elided`;
  return `${FOLDED_VIEW_LABEL}, ${items}, ${lines}`;
}

/**
 * Render the skeleton page: one row per region, in file order, each carrying its anchors.
 *
 * @param input - the file, its total, the depth and the served lines' anchors.
 * @returns the page, or `undefined` when a region's first or last line has no served anchor (the
 * caller then falls open to the served page — a row with a guessed anchor is never emitted).
 */
export async function renderFoldedPage(input: FoldedPageInput): Promise<FoldedPage | undefined> {
  const segments = foldSegments(input.items, input.totalLines, input.foldDepth);
  const served = await input.serve(foldedLineNumbers(segments));
  const byLine = new Map<number, FoldedLine>();
  for (const row of served) byLine.set(row.line, row);

  const rows: string[] = [];
  let itemCount = 0;
  for (const segment of segments) {
    const first = byLine.get(segment.startLine);
    const last = segment.endLine === segment.startLine ? first : byLine.get(segment.endLine);
    if (first === undefined || last === undefined) return undefined;
    if (segment.kind === "item") {
      itemCount += 1;
      rows.push(
        segment.endLine === segment.startLine
          ? `${first.hash}${HASH_SEP}${first.text}`
          : `${first.hash}..${last.hash}${HASH_SEP}${first.text}`,
      );
      continue;
    }
    const count = segment.endLine - segment.startLine + 1;
    rows.push(
      segment.endLine === segment.startLine
        ? `${first.hash}${HASH_SEP}${gapContent(count)}`
        : `${first.hash}..${last.hash}${HASH_SEP}${gapContent(count)}`,
    );
  }

  // WHY: only item rows print content, so the elided count is the file minus the item rows shown —
  // WHY: a gap row names its lines without showing them.
  const header = formatPageHeader({
    label: foldedLabel(itemCount, input.totalLines - itemCount),
    file: input.file,
    totalLines: input.totalLines,
  });
  return { text: [header, ...rows].join("\n") };
}

/** One model-facing note naming why a folded read could not be folded. */
const UNAVAILABLE_REASONS: Readonly<Partial<Record<FoldedUnavailable, string>>> = {
  no_provider: "this file has no supported grammar",
  grammar_unavailable: "its grammar is unavailable",
  cold_grammar: "its grammar is still loading",
  runtime_absent: "the grammar runtime is unavailable",
  provider_declined: "the parser declined this file",
  provider_error: "the parser failed on it",
  boundary_crossing: "no item encloses this file",
  invalid_answer: "the parser gave no usable item",
  not_superset: "the parser gave no usable item",
  unanchored: "its items could not be anchored",
  empty_file: "the file has no lines",
  native_format: "the output format is native (no anchors)",
};

/**
 * The one note row a folded read that fell open states first, so the model never mistakes the
 * page that follows for a skeleton.
 * @param reason - why folding was unavailable.
 * @param fallback - which page follows the note: the served page or the native read page.
 */
export function foldedUnavailableNote(
  reason: FoldedUnavailable,
  fallback: "served" | "native" = "served",
): string {
  const detail = UNAVAILABLE_REASONS[reason] ?? "its structure could not be derived";
  const page = fallback === "native" ? "native read page" : "served page";
  return `[Folded view unavailable: ${detail}. Showing the ${page} instead.]`;
}
