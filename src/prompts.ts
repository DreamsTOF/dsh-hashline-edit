import { HASH_LEN } from "./hashline/alphabet.js";
import { BUNDLED_PROMPTS } from "./prompts-bundled.js";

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
  return out.split("{{HASH_LEN}}").join(String(HASH_LEN));
}

/**
 * Resolve one prompt path to its bundled body.
 *
 * WHY a path rather than a bare name: callers have always named the prompt by its `prompts/`
 * path, and that argument IS the lookup key, so a typo fails at the call site instead of
 * silently serving an empty prompt. Nothing is read from disk — see `prompts-bundled.ts`.
 */
function bundled(relativePath: string): string {
  const name = relativePath.slice(relativePath.lastIndexOf("/") + 1);
  const body = BUNDLED_PROMPTS[name];
  if (body === undefined) {
    throw new Error(
      `unknown bundled prompt: ${relativePath} (bundled: ${Object.keys(BUNDLED_PROMPTS).join(", ")})`,
    );
  }
  return body;
}

export function loadP(relativePath: string, replacements?: Record<string, string>): string {
  return applyReplacements(bundled(relativePath).trim(), replacements);
}

export function loadGuide(relativePath: string, replacements?: Record<string, string>): string[] {
  return applyReplacements(bundled(relativePath), replacements)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));
}
