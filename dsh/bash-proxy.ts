/**
 * Proxy environment for the vendored `msys_bash` shell.
 *
 * The bundled bash inherits the host's scrubbed parent environment, which already carries
 * whatever proxy the launcher exported (or `~/.dsh/.env` set). On a machine where the
 * harness itself was started without those variables, every network command in the shell
 * would go direct until the agent is told a proxy exists. This module supplies the one
 * default that removes that step: `bashProxy` (default `http://127.0.0.1:7897`) is exported
 * into every command, so curl/git/npm/node/python use the local mixed port without the
 * agent ever knowing it is there.
 *
 * The overlay is built for the environment the host merges:
 * - `http_proxy`/`https_proxy`/`all_proxy` (both casings) and `NO_PROXY` (merged with the
 *   loopback entries) carry the configured proxy;
 * - `NODE_USE_ENV_PROXY=1` makes Node CLIs (npm, pnpm, npx, node scripts) honor the same
 *   environment the host already gives its own children;
 * - uppercase names precede lowercase ones so the Windows child-environment merge — which
 *   folds environment names case-insensitively and keeps the last spelling — leaves the
 *   lowercase spelling curl, git, Node and Python read first. Native Windows tools see the
 *   same name case-insensitively.
 *
 * @module dsh-hashline-edit/bash-proxy
 */

/** Proxy URL exported by default when the row config does not name one. */
export const DEFAULT_BASH_PROXY = "http://127.0.0.1:7897";

/** Loopback bypass entries merged into every injected bypass list (matches the host proxy policy). */
const LOOPBACK_NO_PROXY = ["localhost", "127.0.0.1", "::1", "[::1]"] as const;

/** A scheme-less proxy value must be `host:port`; a bare port or path is not guessed at. */
const SCHEME_LESS_PROXY = /^(\[[^\]]+\]|[^:/\s]+):(\d{1,5})$/;

interface BashProxyResolution {
  /** Normalized proxy URL, or undefined when the overlay is disabled or the value is invalid. */
  readonly proxy: string | undefined;
  /** Whether a non-empty value was rejected (invalid syntax or a non-http(s) scheme). */
  readonly invalid: boolean;
}

/**
 * Normalize one `bashProxy` config value.
 *
 * `undefined` selects {@link DEFAULT_BASH_PROXY}; an empty or blank string disables the
 * overlay so the ambient proxy environment passes through; `http://`/`https://` URLs are
 * kept as written and a scheme-less `host:port` gains `http://`. Any other non-empty value
 * is reported as invalid and disables the overlay rather than injecting an unusable URL.
 *
 * @param raw - the config value, possibly a volatile reference already unwrapped by the caller.
 * @returns the normalized proxy (if any) and whether the value was rejected.
 */
export function resolveBashProxy(raw: unknown): BashProxyResolution {
  if (raw === undefined || raw === null) return { proxy: DEFAULT_BASH_PROXY, invalid: false };
  if (typeof raw !== "string") return { proxy: undefined, invalid: true };
  const trimmed = raw.trim();
  if (trimmed === "") return { proxy: undefined, invalid: false };
  let candidate: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else if (SCHEME_LESS_PROXY.test(trimmed)) {
    candidate = `http://${trimmed}`;
  } else {
    return { proxy: undefined, invalid: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { proxy: undefined, invalid: true };
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.hostname === "") {
    return { proxy: undefined, invalid: true };
  }
  return { proxy: candidate, invalid: false };
}

/** Read the ambient bypass list, preferring the lowercase spelling like undici and the host policy. */
function ambientNoProxy(ambient: NodeJS.ProcessEnv): string | undefined {
  for (const name of ["no_proxy", "NO_PROXY"]) {
    const value = ambient[name];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

/**
 * Merge the loopback entries into a bypass list, preserving the caller's entries and order.
 * `*` already bypasses everything and is returned unchanged.
 */
function mergeLoopbackNoProxy(noProxy: string | undefined): string {
  const entries = (noProxy ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.includes("*")) return "*";
  const present = new Set(entries.map((entry) => entry.toLowerCase()));
  for (const loopback of LOOPBACK_NO_PROXY) {
    if (!present.has(loopback.toLowerCase())) entries.push(loopback);
  }
  return entries.join(",");
}

/**
 * Build the proxy environment overlay exported into one `msys_bash` command.
 *
 * @param raw - the row's `bashProxy` config value (unwrapped from any volatile reference).
 * @param ambient - the host environment whose `NO_PROXY` is merged; defaults to `process.env`.
 * @returns the names to merge over the child environment, or `{}` when the overlay is off.
 */
export function bashProxyEnv(
  raw: unknown,
  ambient: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const { proxy } = resolveBashProxy(raw);
  if (proxy === undefined) return {};
  const noProxy = mergeLoopbackNoProxy(ambientNoProxy(ambient));
  // WHY: uppercase first and lowercase last so the host's Windows child-env merge, which
  // WHY: folds case duplicates to the last spelling, keeps the lowercase spelling POSIX
  // WHY: tools read first; native Windows tools see the name case-insensitively.
  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    ALL_PROXY: proxy,
    NO_PROXY: noProxy,
    NODE_USE_ENV_PROXY: "1",
    http_proxy: proxy,
    https_proxy: proxy,
    all_proxy: proxy,
    no_proxy: noProxy,
  };
}
