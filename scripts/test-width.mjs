/**
 * Run a vitest config at an explicit anchor width (3 or 4) by setting
 * PI_BETTER_EDIT_ANCHOR_WIDTH for the child process, so the same suite can be
 * exercised against the shipped 3-char artifact as well as the 4-char default.
 *
 * Usage: node scripts/test-width.mjs <3|4> [vitest path filter ...]
 */
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const width = process.argv[2] ?? "3";
if (width !== "3" && width !== "4") {
  console.error(`test-width: width must be 3 or 4 (got ${JSON.stringify(width)})`);
  process.exit(2);
}
const filters = process.argv.slice(3);
const args = [
  "node_modules/vitest/vitest.mjs",
  "run",
  "--config",
  "vitest.config.windows.ts",
  ...(filters.length > 0 ? filters : ["dsh"]),
];
const child = spawn(process.execPath, args, {
  cwd: root,
  env: { ...process.env, PI_BETTER_EDIT_ANCHOR_WIDTH: width },
  stdio: "inherit",
});
child.on("exit", (code, signal) => process.exit(code ?? (signal === null ? 1 : 1)));
