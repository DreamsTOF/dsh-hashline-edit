/**
 * Mount the vendored compact-batching glob + msys_bash tools (and their shared
 * program-output denoise) from this plugin's own vendor tree, so one plugin owns
 * the whole toolset instead of a second install.
 *
 * WHY a runtime import and not a static one: this package bundles with esbuild, and
 * the vendored module carries file-relative assets (the MSYS2 manifest and the
 * shell tool prompt). A statically resolved import() would be inlined into
 * lib/index.js, moving import.meta.url to the bundle and breaking those paths. A
 * non-literal import(url.href) stays a runtime import, so the same "../vendor/..."
 * resolves from both dsh/ (dev) and lib/ (built) -- both sit one level under the root.
 *
 * @module dsh-hashline-edit/compact-tools
 */
import type { Context } from "@deepseek-ai/cordis";
import { createMsysAdapter } from "./msys/index.js";

/** The vendored mount entry, typed structurally so this file needs none of its types. */
interface VendoredTools {
  mountPresetTools(
    root: Context,
    options: {
      config: Record<string, unknown>;
      isPreset: (agent: unknown) => boolean;
      name: string;
    },
  ): void;
}

/** One load per process: the vendored module and its mounts are process-wide. */
let loading: Promise<void> | undefined;

/** The stateless command adapter shared by every mounted `msys_bash` call. */
const msysAdapter = createMsysAdapter();

/**
 * Live config object handed to the vendored mount. `msys_bash` calls `bashProxyEnv`
 * and `msysAdapter` per command, so a volatile save reaches the next command without
 * a re-mount; each apply replaces the getters on this same object.
 */
const liveConfig: Record<string, unknown> = {
  bashProxyEnv: () => ({}),
  msysAdapter: () => msysAdapter,
};

/**
 * Load and mount the vendored tools once. Safe to call on every apply; later calls
 * reuse the first load and refresh the live config. A rejection is surfaced to the
 * caller, which warns.
 * @param rootCtx - the root context whose agent lifecycle receives the tools.
 * @param bashProxyEnv - returns the proxy environment overlay for the next
 *   `msys_bash` command; read per command from the live config object.
 * @param msysAdapterEnabled - returns whether the command adapter is on for the
 *   next `msys_bash` command; the row's `msysAdapter` kill switch reads live.
 * @returns a promise that settles when the mount entry has run.
 */
export function mountCompactTools(
  rootCtx: Context,
  bashProxyEnv: () => Record<string, string> = () => ({}),
  msysAdapterEnabled: () => boolean = () => true,
): Promise<void> {
  liveConfig["bashProxyEnv"] = bashProxyEnv;
  liveConfig["msysAdapter"] = () => (msysAdapterEnabled() ? msysAdapter : undefined);
  if (loading !== undefined) return loading;
  loading = (async () => {
    const url = new URL("../vendor/compact-batching/lib/preset-tools.js", import.meta.url);
    const vendor = (await import(url.href)) as VendoredTools;
    vendor.mountPresetTools(rootCtx, {
      config: liveConfig,
      // WHY: hashline is the tool owner now, so every agent it serves gets the file
      // WHY: capability and the shell; the vendored mount still early-returns on a
      // WHY: platform with no vendored artefact.
      isPreset: () => true,
      name: "dsh-hashline-edit",
    });
  })();
  return loading;
}
