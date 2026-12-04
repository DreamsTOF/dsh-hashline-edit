import { readFileSync } from "node:fs";

import { HASH_LEN } from "./hashline/alphabet.js";
import { getRowGutter } from "./hashline/row-mode.js";

/**
 * Resolve template variables in shipped prompt prose. Beyond caller-supplied replacements, the
 * anchor-width token is ALWAYS resolved from the live `HASH_LEN`: the width is a build-time setting
 * (ADR-0020), so any prompt that quotes it must not hardcode a digit.
 */
function applyReplacements(content: string, replacements?: Record<string, string>): string {
  let out = content;
  if (replacements) {
    for (const [key, value] of Object.entries(replacements)) {
      out = out.split(`{{${key}}}`).join(value);
    }
  }
  const withWidth = out.split("{{HASH_LEN}}").join(String(HASH_LEN));
  const gutter = getRowGutter();
  return withWidth
    .split("{{GUTTER}}")
    .join(gutter === "native" ? ": " : gutter === "bare" ? "" : "→");
}

export function loadP(relativePath: string, replacements?: Record<string, string>): string {
  const content = readFileSync(new URL(relativePath, import.meta.url), "utf-8").trim();
  return applyReplacements(content, replacements);
}

export function loadGuide(relativePath: string, replacements?: Record<string, string>): string[] {
  const content = readFileSync(new URL(relativePath, import.meta.url), "utf-8");
  return applyReplacements(content, replacements)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));
}
