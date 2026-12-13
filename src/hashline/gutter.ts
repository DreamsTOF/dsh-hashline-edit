/**
 * Historical row-gutter tolerance — the only surviving part of the retired line-number gutter.
 *
 * WHY it outlives the gutter: served rows are bare `HASH│content` and no line number is ever
 * rendered again, but a session, a transcript, or a store can still hold rows written while the
 * `arrow` (`12→`) and `native` (`12: `) gutters were live. Parsers read those rows back through the
 * helpers below so an old paste still resolves to its anchor instead of failing on a line number.
 *
 * Tolerance only: nothing here may ever build a row. The one row shape is `HASH│content`.
 */

/**
 * Regex source for one optional historical row gutter prefix — a single line (`12→`, `12: `) or a
 * folded range (`12..30→`, `12..30: `), shared by every parser and test helper that reads an old row
 * back. Tolerance only, never rendered: no escapes (`[0-9]`/`[.]`), so callers can embed it as
 * `(?:${ROW_GUTTER_PREFIX})?` without rewriting it.
 */
export const ROW_GUTTER_PREFIX = "(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))";

// WHY: one compiled pattern derived from the constant — the stripper and every parser must agree
// WHY: on the prefix shape, and a second hand-written copy is exactly how they drift apart.
const ROW_GUTTER_RE = new RegExp(`^${ROW_GUTTER_PREFIX}`);

/** Strip one leading historical row gutter prefix from a row-like line, if present. */
export function stripLineGutter(text: string): string {
  return text.replace(ROW_GUTTER_RE, "");
}
