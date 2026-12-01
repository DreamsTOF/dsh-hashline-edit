/**
 * The display-only line-number gutter helpers, plus the shared prefix regex every parser reads back.
 * The active mode lives in ./row-mode.ts (a live setting); these are pure conveniences over it.
 */
import { getRowGutter } from "./row-mode.js";

export type { RowGutter } from "./row-mode.js";
export {
  ROW_GUTTER_ENV_VAR,
  ROW_GUTTER_DEFAULT,
  resolveRowGutter,
  getRowGutter,
  applyConfigRowGutter,
} from "./row-mode.js";

/** The prefix one numbered row carries before its anchor/content: `12→` (arrow) or `12: ` (native). */
export function lineGutter(lineNumber: number): string {
  return getRowGutter() === "native" ? `${lineNumber}: ` : `${lineNumber}→`;
}

/** The prefix a folded range row carries: `12..30→` (arrow) or `12..30: ` (native). */
export function rangeGutter(startLine: number, endLine: number): string {
  return getRowGutter() === "native" ? `${startLine}..${endLine}: ` : `${startLine}..${endLine}→`;
}

/**
 * Regex source for one optional row gutter prefix (arrow or native, single line or folded range),
 * shared by every parser and test helper that reads a served row back. No escapes: `[0-9]`/`[.]`.
 */
export const ROW_GUTTER_PREFIX = "(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))";

/** Strip one leading row gutter prefix (arrow or native) from a row-like line, if present. */
export function stripLineGutter(text: string): string {
  return text.replace(/^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))/, "");
}
