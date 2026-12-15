/**
 * Pre-parse normalization for the conventional update-patch shape models sometimes emit.
 *
 * Two unambiguous, purely cosmetic slips are repaired and nothing else:
 *
 * - a bare `}` line inside an update hunk directly after a `+`/`-` line is a context line whose
 *   leading space was dropped, so it becomes ` }`;
 * - the closing marker `*** End of Patch` is normalized to `*** End Patch`.
 *
 * WHY so conservative: additions, deletions, file names and every other context line are already
 * unambiguous; guessing at them could silently change the patch's meaning. Any input that is not
 * exactly `*** Begin Patch` … `*** End Patch` made only of `*** Update File:` sections returns
 * unchanged, and running the function twice changes nothing the first call did not already fix.
 *
 * @module dsh-hashline-edit/apply-patch/normalize
 */

/**
 * Normalize one raw patch input before parsing.
 * @param input - the raw patch text.
 * @returns the same text when nothing applies; the normalized text otherwise.
 */
export function normalizePatch(input: string): string {
  if (!input.startsWith("*** Begin Patch\n") || !/\n\*\*\* End(?: of)? Patch\n?$/.test(input)) {
    return input;
  }
  const rows = input.split("\n");
  const end = rows.length - (rows.at(-1) === "" ? 2 : 1);
  let inHunk = false;
  let update = false;
  for (let i = 1; i < end; i++) {
    const row = rows[i] ?? "";
    if (row.startsWith("*** Update File: ")) {
      update = true;
      inHunk = false;
      continue;
    }
    if (!update) return input;
    if (row === "@@" || row.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (row === "*** End of File") {
      inHunk = false;
      continue;
    }
    if (!inHunk) return input;
    if (row === "}" && /^[+-]/.test(rows[i - 1] ?? "")) rows[i] = " }";
    else if (!/^[ +-]/.test(row)) return input;
  }
  rows[end] = "*** End Patch";
  return rows.join("\n");
}
