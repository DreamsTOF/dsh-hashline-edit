/**
 * Anchor width — the single owner of the anchor's length and shape.
 *
 * WHY an environment variable rather than a settings-file key: `alphabet.ts` is a zero-import leaf
 * and every shape, regex, bitset and capacity constant below is derived at module load, so the
 * width can only be a process-wide, load-time value. The build bakes it via esbuild `define`
 * (`__ANCHOR_WIDTH__`), so a shipped bundle carries a literal and never reads the environment; the
 * anchor generation (`hash-identity.ts`) folds the width in, so a width switch is a hard generation
 * miss (re-read), never a cross-width hit.
 */
export const ANCHOR_WIDTH_ENV_VAR = "PI_BETTER_EDIT_ANCHOR_WIDTH";

/** Supported widths; anything else is rejected at load so a typo cannot silently pick a stale width. */
const SUPPORTED_WIDTH_TOKENS = ["3", "4"] as const;

/** Default width when the env var is unset/empty — the historical default. */
const DEFAULT_WIDTH = 4;

/**
 * Resolve the anchor width from an environment map. Pure and dependency-free so the leaf stays a
 * leaf and the ladder is unit-testable without mutating `process.env`.
 */
export function resolveAnchorWidth(env: Record<string, string | undefined>): number {
  const raw = env[ANCHOR_WIDTH_ENV_VAR];
  if (raw === undefined || raw.trim() === "") return DEFAULT_WIDTH;
  const value = raw.trim();
  if (value === "3") return 3;
  if (value === "4") return 4;
  throw new Error(
    `${ANCHOR_WIDTH_ENV_VAR} must be ${SUPPORTED_WIDTH_TOKENS.join(" or ")} (got ${JSON.stringify(raw)}).`,
  );
}

/**
 * Build-time bake hook. The dsh build passes esbuild `define: __ANCHOR_WIDTH__ = <width>` so the
 * shipped bundle carries a literal width and NEVER consults the environment at runtime. Without a
 * define (vitest / an unbundled dev import) the `typeof` guard falls back to the resolver above.
 */
declare const __ANCHOR_WIDTH__: number | undefined;

export const HASH_LEN =
  typeof __ANCHOR_WIDTH__ === "number" ? __ANCHOR_WIDTH__ : resolveAnchorWidth(process.env);

export const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const ALPHA_SAFE = ALPHA.replace(/-/g, "\\-");

// SAFETY: ALPHA is a fixed 62-char alphanumeric constant; ALPHA_SAFE escapes the only regex meta ("-") and pattern length is bounded to 62 chars — no user input, no ReDoS, linear character class.
export const ALPHA_RE = new RegExp(`^[${ALPHA_SAFE}]+$`);

export const HASH_CLASS = `[${ALPHA_SAFE}]{${HASH_LEN}}`;

// SAFETY: HASH_CLASS is derived from the trusted alphabet at the configured width, bounded length, no nested quantifiers or backtracking — linear match, no ReDoS; not built from user input.
export const HASH_RE = new RegExp(`^${HASH_CLASS}$`);

/**
 * The anchor-list shape the store persists: every entry must be a current-generation anchor.
 *
 * WHY: lives beside `HASH_RE` — the shape's single owner — rather than beside any one caller, so a
 * WHY: row validated on write and re-validated on read cannot disagree about what an anchor is.
 */
export function isValidHashList(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const hash of value) {
    if (typeof hash !== "string" || !HASH_RE.test(hash)) return false;
  }
  return true;
}
