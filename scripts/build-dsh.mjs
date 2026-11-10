#!/usr/bin/env node
/**
 * Builds the dsh plugin package.
 *
 * Two artifacts, both from `dsh/index.ts`:
 * - `lib/index.js` — one ESM bundle for the Cordis loader. Everything the deployment owns stays
 *   external (`@deepseek-ai/*`, the core's runtime dependencies, and typebox), and the pi utility
 *   package is aliased to `dsh/host-compat.ts`, so the bundle never ships or imports pi.
 * - `lib/types/**` — declaration output from `tsconfig.dsh.json`, whose `paths` mapping applies the
 *   same aliasing for typechecking and declaration emit.
 *
 * The guards after the bundle step are the build contract: no inlined `node_modules` input (the
 * externals list is what keeps a second host graph from being vendored), no pi specifier in the
 * output, and no bare import outside the allowlist. A new import cannot slip in silently.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(ROOT, "dsh", "index.ts");
const OUTFILE = join(ROOT, "lib", "index.js");
const TYPES_DIR = join(ROOT, "lib", "types");
const TYPES_ENTRY = join(TYPES_DIR, "dsh", "index.d.ts");
const TSCONFIG = join(ROOT, "tsconfig.dsh.json");
const HOST_COMPAT = join(ROOT, "dsh", "host-compat.ts");
const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const CLIENT_ENTRY = join(ROOT, "dsh", "client", "index.tsx");
const CLIENT_OUTFILE = join(ROOT, "lib", "client.js");

/**
 * Host-provided and runtime dependencies stay external. `@deepseek-ai/*` is the deployment's own
 * module graph; the rest are resolved from the plugin's `dependencies` or `optionalDependencies`
 * at the profile's node_modules. `web-tree-sitter` is the optional read-expansion grammar runtime
 * (loaded by dynamic import, absent-tolerant), so it must not be vendored into the bundle.
 */
const EXTERNALS = [
  "@deepseek-ai/*",
  "diff",
  "file-type",
  "unbash",
  "web-tree-sitter",
  "xxhash-wasm",
];

const NODE_BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));

/** Thrown for every build-contract violation, so the exit path is one place. */
class BuildFailure extends Error {}

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  throw new BuildFailure(message);
}

/**
 * Match one bare specifier against the external allowlist.
 * @param {string} specifier
 * @returns {boolean}
 */
function isAllowedSpecifier(specifier) {
  if (specifier.startsWith(".") || specifier.startsWith("/")) return true;
  const bare = specifier.replace(/^node:/, "");
  if (NODE_BUILTINS.has(bare)) return true;
  return EXTERNALS.some((pattern) =>
    pattern.endsWith("/*")
      ? specifier.startsWith(`${pattern.slice(0, -1)}`)
      : specifier === pattern,
  );
}

/**
 * Enforce the externalization contract on the finished bundle.
 * @param {import("esbuild").Metafile} metafile
 * @returns {void}
 */
function assertExternalContract(metafile) {
  const inlined = Object.keys(metafile.inputs).filter((input) => input.includes("node_modules/"));
  if (inlined.length > 0) {
    fail(`host packages must stay external, but the bundle inlined: ${inlined.sort().join(", ")}`);
  }

  const output = Object.values(metafile.outputs).find((entry) => entry.entryPoint !== undefined);
  if (output === undefined) fail("esbuild metafile has no bundle output");
  const disallowed = output.imports
    .filter((item) => !item.external || !isAllowedSpecifier(item.path))
    .map((item) => item.path);
  if (disallowed.length > 0) {
    fail(`the dsh bundle imports undeclared externals: ${disallowed.sort().join(", ")}`);
  }

  const source = readFileSync(OUTFILE, "utf-8");
  if (source.includes("@earendil-works") || source.includes("pi-coding-agent")) {
    fail(`the dsh bundle must not reference pi, but ${relative(ROOT, OUTFILE)} does`);
  }
}

/** Bundle the plugin entry with the dsh aliasing and externals. */
async function bundle() {
  if (!existsSync(ENTRY)) fail(`entry ${relative(ROOT, ENTRY)} is missing`);
  if (!existsSync(HOST_COMPAT)) fail(`host shim ${relative(ROOT, HOST_COMPAT)} is missing`);

  const result = await build({
    entryPoints: [ENTRY],
    outfile: OUTFILE,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    metafile: true,
    external: EXTERNALS,
    alias: { [PI_PACKAGE]: HOST_COMPAT },
    // ADR-0020: bake the anchor width into the bundle as a literal so the shipped plugin never
    // reads an environment variable at runtime. Unset builds the 3-char default;
    // PI_BETTER_EDIT_ANCHOR_WIDTH=4 builds a fully 4-char artifact.
    define: { __ANCHOR_WIDTH__: String(anchorWidth()) },
    logLevel: "warning",
  });
  if (result.metafile === undefined)
    fail("esbuild returned no metafile; externalization unchecked");
  else assertExternalContract(result.metafile);
  assertOutput(OUTFILE);
}

/** Resolve the anchor width baked into this build (build-time only, default 3). */
function anchorWidth() {
  const raw = process.env.PI_BETTER_EDIT_ANCHOR_WIDTH?.trim();
  if (raw === undefined || raw === "") return 3;
  if (raw === "3") return 3;
  if (raw === "4") return 4;
  fail(`PI_BETTER_EDIT_ANCHOR_WIDTH must be 3 or 4 (got ${JSON.stringify(raw)})`);
}

/** Emit the public declarations through the dsh tsconfig (pi aliased to the shim). */
function emitTypes() {
  const tsc = join(ROOT, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tsc)) fail("typescript is not installed; run pnpm install before building");
  rmSync(TYPES_DIR, { recursive: true, force: true });
  execFileSync(process.execPath, [tsc, "-p", TSCONFIG], { cwd: ROOT, stdio: "inherit" });
  assertOutput(TYPES_ENTRY);
  const entryTypes = readFileSync(TYPES_ENTRY, "utf-8");
  if (entryTypes.includes("@earendil-works")) {
    fail(`${relative(ROOT, TYPES_ENTRY)} still references pi`);
  }
}

/**
 * @param {string} path
 * @returns {void}
 */
function assertOutput(path) {
  if (!existsSync(path) || statSync(path).size === 0) {
    fail(`build did not produce ${relative(ROOT, path)}`);
  }
}

/**
 * Bundle the browser half into the host's `window.__ModuleLoader__` CommonJS
 * envelope. React and the host client packages stay external; the loader's
 * `require` resolves them at runtime.
 */
async function bundleClient() {
  if (!existsSync(CLIENT_ENTRY)) return;
  const result = await build({
    entryPoints: [CLIENT_ENTRY],
    bundle: true,
    write: false,
    platform: "browser",
    format: "cjs",
    target: "es2020",
    jsx: "automatic",
    external: ["react", "react/jsx-runtime", "react-dom", "@deepseek-ai/*"],
    logLevel: "warning",
  });
  const file = result.outputFiles?.[0];
  if (file === undefined) fail("client bundle produced no output");
  const code = file.text;
  if (code.includes("@earendil-works") || code.includes("pi-coding-agent")) {
    fail("the client bundle must not reference pi");
  }
  const wrapped =
    'window.__ModuleLoader__.load({id:"dsh-hashline-edit",factory:(require)=>{' +
    "const module={exports:{}};const exports=module.exports;" +
    `(function(module,exports,require){\n${code}\n})(module,module.exports,require);` +
    "return module.exports;}});\n";
  writeFileSync(CLIENT_OUTFILE, wrapped);
  assertOutput(CLIENT_OUTFILE);
}

try {
  await bundle();
  await bundleClient();
  emitTypes();
  const bytes = statSync(OUTFILE).size;
  const clientBytes = existsSync(CLIENT_OUTFILE) ? statSync(CLIENT_OUTFILE).size : 0;
  console.log(
    `build-dsh: wrote ${relative(ROOT, OUTFILE)} (${bytes} bytes, anchor width ${anchorWidth()}), ` +
      `${relative(ROOT, CLIENT_OUTFILE)} (${clientBytes} bytes) and ${relative(ROOT, TYPES_DIR)}/`,
  );
} catch (error) {
  if (error instanceof BuildFailure) {
    process.exitCode = 1;
    console.error(`build-dsh: ${error.message}`);
  } else {
    throw error;
  }
}
