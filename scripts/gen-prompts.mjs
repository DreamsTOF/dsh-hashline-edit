#!/usr/bin/env node
/**
 * Compile `prompts/*.md` into `src/prompts-bundled.ts`.
 *
 * WHY: the shipped plugin must carry its prompt prose INSIDE the code. A prompt file on disk is a
 * second copy that an installer can leave stale, and any host-side override directory can shadow
 * it. Generating a literal table means the text the model sees is exactly the text of the
 * installed version: reinstalling the plugin updates the prompts with no other step.
 *
 * `{{HASH_LEN}}` is NOT resolved here: `src/prompts.ts` substitutes it from the live `HASH_LEN`
 * at call time (ADR-0020), so a 4-char build cannot ship a 3-char prompt.
 *
 * The output is committed, so a checkout without a build step still typechecks and tests; the
 * build regenerates it before bundling. `--check` exits non-zero when the file is stale.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROMPTS_DIR = join(ROOT, "prompts");
const OUT_FILE = join(ROOT, "src", "prompts-bundled.ts");

/** Escape a prompt body into a template literal, keeping newlines verbatim. */
function literal(text) {
  return `\`${text.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${")}\``;
}

/** Every shipped prompt file, sorted for a stable diff. */
function promptFiles() {
  return readdirSync(PROMPTS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
}

/** Render the generated module. */
function render() {
  const entries = promptFiles().map((name) => {
    // WHY trailing newlines stripped: `loadP` has always trimmed, and `loadGuide` splits on the
    // remaining lines — a trailing newline would emit an empty bullet.
    const text = readFileSync(join(PROMPTS_DIR, name), "utf-8").replace(/\n+$/, "");
    return `  ${JSON.stringify(name)}: ${literal(text)},`;
  });
  return `/**
 * GENERATED FILE — do not edit by hand.
 *
 * Source of truth: \`prompts/*.md\`. Regenerate with \`node scripts/gen-prompts.mjs\`
 * (\`pnpm run build\` runs it first). The prose lives inline so reinstalling the plugin is
 * the only way — and the only needed way — to change what the model reads.
 *
 * @module dsh-hashline-edit/prompts-bundled
 */

/** Every shipped prompt body, keyed by its \`prompts/<name>.md\` basename. */
export const BUNDLED_PROMPTS: Readonly<Record<string, string>> = {
${entries.join("\n")}
};
`;
}

const next = render();
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(OUT_FILE, "utf-8");
  } catch {
    current = "";
  }
  if (current !== next) {
    console.error(
      `gen-prompts: ${relative(ROOT, OUT_FILE)} is stale; run 'node scripts/gen-prompts.mjs'`,
    );
    process.exitCode = 1;
  } else {
    console.log(`gen-prompts: ${relative(ROOT, OUT_FILE)} is up to date`);
  }
} else {
  writeFileSync(OUT_FILE, next);
  console.log(
    `gen-prompts: wrote ${relative(ROOT, OUT_FILE)} (${promptFiles().length} prompts inlined)`,
  );
}
