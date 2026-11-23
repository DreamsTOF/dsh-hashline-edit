/**
 * Auto relative indentation for `edit` payloads (`indent: "auto"`, ADR-0030).
 *
 * The anchor line supplies the base indentation; the payload supplies the block. A snippet written
 * flush-left — or uniformly indented, as a model naturally writes one — is re-based onto the anchor
 * line so the written bytes land at the depth the model meant, without the model having to count the
 * anchor's columns and without a re-read to learn them.
 *
 * The transform is pure and literal: the common prefix is measured over the payload's own characters,
 * so a tab stays a tab and a space stays a space, and an empty (or whitespace-only) line is never
 * padded. Nothing here mutates; the pipeline decides where the result goes.
 */

/** The leading whitespace of one line — spaces and tabs only, matched as written. */
export function leadingWhitespaceOf(line: string): string {
  let end = 0;
  while (end < line.length && (line[end] === " " || line[end] === "\t")) end += 1;
  return line.slice(0, end);
}

/** A payload line that carries no content, so it is neither measured nor re-indented. */
function isBlankLine(line: string): boolean {
  return line.trim() === "";
}

/**
 * The longest common leading-whitespace literal prefix of the non-blank lines, or `""` when they do
 * not share one. A blank line is excluded: it has no content to align and keeping it out is what lets
 * a blank separator inside the snippet survive verbatim.
 */
function commonIndentPrefix(lines: readonly string[]): string {
  let prefix: string | undefined;
  for (const line of lines) {
    if (isBlankLine(line)) continue;
    const indent = leadingWhitespaceOf(line);
    if (prefix === undefined) {
      prefix = indent;
      if (prefix === "") return "";
      continue;
    }
    let shared = 0;
    while (shared < prefix.length && shared < indent.length && prefix[shared] === indent[shared]) {
      shared += 1;
    }
    prefix = prefix.slice(0, shared);
    if (prefix === "") return "";
  }
  return prefix ?? "";
}

/** What one `indent: "auto"` transform did, so the model channel can report it without a re-read. */
export interface AutoIndentResult {
  /** The payload text with the shared prefix removed and the base indent written onto every line. */
  text: string;
  /** True when at least one byte of the payload changed. */
  changed: boolean;
  /** How many non-blank payload lines differ from the submitted ones. */
  changedLines: number;
  /** The literal prefix removed from every non-blank line (`""` when none was shared). */
  strippedPrefix: string;
}

/**
 * Re-base `text` onto `baseIndent`: strip the payload's own longest common leading-whitespace prefix,
 * then prefix every non-blank line with the base indent. Blank lines are carried through untouched
 * (they are written as the model wrote them, never padded).
 */
export function applyAutoIndent(text: string, baseIndent: string): AutoIndentResult {
  const lines = text.split("\n");
  const strippedPrefix = commonIndentPrefix(lines);
  let changedLines = 0;
  const rebased = lines.map((line) => {
    if (isBlankLine(line)) return line;
    const next = `${baseIndent}${line.slice(strippedPrefix.length)}`;
    if (next !== line) changedLines += 1;
    return next;
  });
  const nextText = rebased.join("\n");
  return {
    text: nextText,
    changed: nextText !== text,
    changedLines,
    strippedPrefix,
  };
}

/** A human-readable rendering of one indentation prefix (spaces/tabs counted; anything else quoted). */
function describeIndent(indent: string): string {
  if (indent === "") return "no indentation";
  if (/^ +$/.test(indent)) {
    return indent.length === 1 ? "1 space" : `${indent.length} spaces`;
  }
  if (/^\t+$/.test(indent)) {
    return indent.length === 1 ? "1 tab" : `${indent.length} tabs`;
  }
  return `the exact prefix ${JSON.stringify(indent)}`;
}

/** The applied-indentation facts one item reports through the warnings channel. */
export interface IndentSummary {
  /** The anchor line's leading whitespace the payload was aligned to. */
  baseIndent: string;
  /** The payload's own shared prefix that was removed before the base indent was written. */
  strippedPrefix: string;
  /** How many non-blank payload lines moved. */
  changedLines: number;
}

/**
 * The model-facing note for one applied auto-indent. It reports facts only (the anchor's indentation,
 * the removed prefix, the number of lines) so the model can see the written indentation without a
 * re-read; it never asks the model to do anything.
 */
export function buildIndentNote(args: { ref: string; summary: IndentSummary }): string {
  const { ref, summary } = args;
  const stripped =
    summary.strippedPrefix === ""
      ? ""
      : `; a shared ${describeIndent(summary.strippedPrefix)} prefix was dropped from the payload`;
  return `${ref}: "indent": "auto" re-indented ${summary.changedLines} line(s) to the anchor line's ${describeIndent(summary.baseIndent)}${stripped}.`;
}
