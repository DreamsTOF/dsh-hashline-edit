/**
 * Read page metadata and the incomplete-page footer.
 *
 * A read page is the slice of a file one call rendered. Its text stays the model-facing page
 * (`HASH│content` rows or verbatim text), while this module derives the structured `page`
 * value beside it and the one footer a budget-truncated page owes: an explicit, honest signal
 * that the page stopped before the requested range ended.
 *
 * WHY this is computed from `PrepareResult` and the effective windows instead of re-reading the
 * rendered text: `prepareFile` already knows the exact shown range, the continuation offset and
 * which budget cut the page, so re-parsing the text could only disagree with it.
 *
 * @module dsh-hashline-edit/tools/read-page
 */
import { AUTO_READ_MAX } from "../../src/constants.js";
import { DEFAULT_MAX_BYTES, formatSize } from "../../src/host-utils.js";
import type { PrepareResult } from "../../src/file-content/index.js";

/** Which budget cut a read page: the byte cap or the line cap. */
type ReadPageTruncatedBy = "bytes" | "lines";

/** The lines one page rendered, 1-based and inclusive. */
interface ReadPageRange {
  readonly startLine: number;
  readonly endLine: number;
}

/**
 * The structured metadata of one served/verbatim read page.
 *
 * `complete` means the requested page was not cut by the byte/line budget: a whole-file read
 * reached EOF, and an explicit window rendered its entire range. A window that extends past EOF
 * is complete too — the file ended, the budget did not. A truncated page names the budget that
 * stopped it and, for a single page / whole-file read, where to continue.
 */
export interface ReadPageMetadata {
  /** 1-based line the page starts at (the first shown line, or the page start when none showed). */
  readonly offset: number;
  /** The file's total visible line count. */
  readonly totalLines: number;
  /** The lines the page actually rendered; absent when the page showed no rows. */
  readonly shownRange?: ReadPageRange;
  /** Where a single page continues; absent for multi-window pages (there is no single continuation). */
  readonly nextOffset?: number;
  /** The budget that cut the page; present only when `complete` is false. */
  readonly truncatedBy?: ReadPageTruncatedBy;
  /** Whether the requested page was rendered without a byte/line budget cut. */
  readonly complete: boolean;
}

/** The page metadata plus the footer text an incomplete page carries. */
export interface ReadPageProjection {
  readonly page: ReadPageMetadata;
  /** The model-facing footer, present only when the page is incomplete. */
  readonly footer?: string;
}

/** What the projection reads off a prepared text page. */
export interface ReadPageInput {
  readonly prepared: Pick<
    PrepareResult,
    "truncation" | "nextOffset" | "shownRange" | "lineTotals" | "preview"
  >;
  /** The effective offset windows after expansion; absent for a whole-file read. */
  readonly windows: readonly { readonly offset: number; readonly limit: number }[] | undefined;
}

/**
 * The marker a multi-window page prints for a window the shared budget left unshown.
 * WHY it is also checked here: the shared-budget skip branch can drop a window without
 * `truncateHead` reporting a truncation (an all-empty single row under a zero byte budget),
 * and the page must still be honest that the request was cut.
 */
const BUDGET_EXHAUSTED_MARKER = "[Read budget exhausted; this window is not shown.";

/** The human phrase naming why the page stopped. */
/**
 * The human phrase naming why the page stopped.
 * WHY the page-wide caps and not `truncation.maxBytes`/`maxLines`: a cut multi-window section's
 * truncation reports only the budget it had left (0 lines for a skipped window), while the footer
 * names the page budget the model actually hit.
 */
function stopReason(truncatedBy: ReadPageTruncatedBy | undefined): string {
  if (truncatedBy === "lines") return `stopped at ${AUTO_READ_MAX} lines`;
  if (truncatedBy === "bytes") return `stopped at ${formatSize(DEFAULT_MAX_BYTES)}`;
  return "stopped at the read budget";
}

/** The one footer a budget-truncated page appends, naming its range, stop and continuation. */
function incompleteFooter(page: ReadPageMetadata, stop: string, multi: boolean): string {
  if (multi) {
    return `[Read page incomplete: some requested windows were cut by the read budget (${stop}); re-read the cut windows individually with offset and limit.]`;
  }
  const range = page.shownRange;
  const showed =
    range === undefined
      ? `showed no lines of ${page.totalLines}`
      : `showed lines ${range.startLine}-${range.endLine} of ${page.totalLines}`;
  const continuation =
    page.nextOffset === undefined ? "" : `; continue with offset=${page.nextOffset}`;
  return `[Read page incomplete: ${showed} (${stop})${continuation}.]`;
}

/**
 * Project one prepared served/verbatim page into its metadata and optional incomplete footer.
 * Folded pages do not come through here: they are a skeleton over the whole file, not a budgeted
 * line page, and their behavior carries no page metadata or footer.
 */
export function readPageFor(input: ReadPageInput): ReadPageProjection {
  const { prepared, windows } = input;
  const multi = windows !== undefined && windows.length > 1;
  const firstOffset = windows?.[0]?.offset ?? 1;
  const truncation = prepared.truncation;
  const budgetCut = truncation?.truncated === true;
  const skippedCut = multi && prepared.preview.includes(BUDGET_EXHAUSTED_MARKER);
  const truncated = budgetCut || skippedCut;
  const truncatedBy: ReadPageTruncatedBy | undefined = truncated
    ? ((budgetCut ? truncation?.truncatedBy : undefined) ?? "bytes")
    : undefined;
  const shownRange =
    prepared.shownRange === undefined
      ? undefined
      : { startLine: prepared.shownRange.startLine, endLine: prepared.shownRange.endLine };
  const offset = multi ? firstOffset : (shownRange?.startLine ?? firstOffset);
  const nextOffset = multi ? undefined : prepared.nextOffset;
  const page: ReadPageMetadata = {
    offset,
    totalLines: prepared.lineTotals.visible,
    ...(shownRange === undefined ? {} : { shownRange }),
    ...(nextOffset === undefined ? {} : { nextOffset }),
    ...(truncatedBy === undefined ? {} : { truncatedBy }),
    complete: !truncated,
  };
  if (!truncated) return { page };
  return { page, footer: incompleteFooter(page, stopReason(truncatedBy), multi) };
}
