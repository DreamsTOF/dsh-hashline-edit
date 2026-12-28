/**
 * Child-environment construction for the msys_bash command adapter.
 *
 * Sets UTF-8-friendly per-tool variables without changing Python's default file
 * encoding, curates the child PATH (child-only, never the global environment),
 * and prepends the generated shim directory for missing MSYS2 commands.
 *
 * @module dsh-hashline-edit/msys/env
 */
import { delimiter } from "node:path";
import type { PathContext } from "./path-map.js";
import { ensureShimDir } from "./shims.js";

/** Result of building one child environment. */
interface BuiltMsysEnv {
  readonly env: Record<string, string>;
  readonly shimDir: string | undefined;
  readonly warnings: readonly string[];
}

const PATH_DENY = [
  /^[a-z]:\/windows\.x64_193000_db_home\/bin$/iu,
  /^[a-z]:\/msys64\/mingw64\/bin$/iu,
];

const MAVEN_ENCODING_FLAGS =
  "-Dfile.encoding=UTF-8 -Dstdout.encoding=UTF-8 -Dstderr.encoding=UTF-8";

function findKey(env: Record<string, string | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return key;
  }
  return undefined;
}

function getValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const key = findKey(env, name);
  return key === undefined ? undefined : env[key];
}

function setValue(env: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key !== name && key.toLowerCase() === lower) delete env[key];
  }
  env[name] = value;
}

function splitPath(value: string): string[] {
  const separator = value.includes(";") ? ";" : delimiter;
  return value.split(separator);
}

function normalizeEntry(entry: string): string {
  return entry
    .trim()
    .replace(/^["']|["']$/g, "")
    .replaceAll("\\", "/");
}

function isDenied(entry: string): boolean {
  return PATH_DENY.some((pattern) => pattern.test(entry));
}

/**
 * Build the child environment overrides. The input is copied; the caller's
 * object is never mutated. Existing caller-provided values win over defaults.
 */
export function buildMsysEnv(options: {
  readonly env: Record<string, string | undefined>;
  readonly context: PathContext;
}): BuiltMsysEnv {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) {
    if (typeof value === "string") env[key] = value;
  }
  const warnings: string[] = [];

  if (getValue(env, "PYTHONIOENCODING") === undefined) setValue(env, "PYTHONIOENCODING", "utf-8");
  if (getValue(env, "LC_MESSAGES") === undefined) setValue(env, "LC_MESSAGES", "C");
  if (getValue(env, "PGCLIENTENCODING") === undefined) setValue(env, "PGCLIENTENCODING", "UTF8");

  const existingMavenOpts = getValue(env, "MAVEN_OPTS");
  if (existingMavenOpts === undefined || !existingMavenOpts.includes("-Dfile.encoding=")) {
    setValue(
      env,
      "MAVEN_OPTS",
      existingMavenOpts === undefined || existingMavenOpts.trim() === ""
        ? MAVEN_ENCODING_FLAGS
        : existingMavenOpts.trim() + " " + MAVEN_ENCODING_FLAGS,
    );
  }

  const shimDir = ensureShimDir({
    dshHome: options.context.dshHome,
    prefix: options.context.prefix,
  });
  const currentPath = getValue(env, "PATH") ?? "";
  const entries = splitPath(currentPath)
    .map(normalizeEntry)
    .filter((entry) => entry !== "");
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const entry of entries) {
    const key = entry.toLowerCase();
    if (seen.has(key) || isDenied(entry)) continue;
    seen.add(key);
    kept.push(entry);
  }
  const rootBin = normalizeEntry(options.context.root + "/bin");
  const rootBinKey = rootBin.toLowerCase();
  const rootIndex = kept.findIndex((entry) => entry.toLowerCase() === rootBinKey);
  if (rootIndex === -1) kept.unshift(rootBin);
  else if (rootIndex > 0) {
    kept.splice(rootIndex, 1);
    kept.unshift(rootBin);
  }
  const withShim =
    shimDir === undefined
      ? kept
      : [
          normalizeEntry(shimDir),
          ...kept.filter((entry) => entry.toLowerCase() !== normalizeEntry(shimDir).toLowerCase()),
        ];
  setValue(env, "PATH", withShim.join(delimiter));

  return { env, shimDir, warnings };
}
