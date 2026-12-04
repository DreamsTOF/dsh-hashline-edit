/**
 * The active line-number gutter mode, shared by every renderer and by the anchor codebook.
 *
 * WHY module state + a setter rather than a load-time constant: the mode is a live plugin setting
 * (the `rowGutter` Volatile switch: `arrow` / `native` / `bare`). The host re-mounts agents on a
 * volatile update, and the plugin calls `applyConfigRowGutter()` then `configureAnchorSpace()` so the
 * codebook, capacity and anchor generation all follow the switch. A `bare` switch additionally drops
 * the two-token codebook and the all-digit reservation (full base62, no line numbers). Changing the
 * mode invalidates old anchors (new generation) — the caller opens a fresh session.
 * `PI_BETTER_EDIT_ROW_GUTTER` pins the mode for tests/CI and wins over config.
 */
export type RowGutter = "arrow" | "native" | "bare";

export const ROW_GUTTER_ENV_VAR = "PI_BETTER_EDIT_ROW_GUTTER";

/** Arrow is the default: it does not merge with the following anchor token. */
export const ROW_GUTTER_DEFAULT: RowGutter = "arrow";

export function resolveRowGutter(env: Record<string, string | undefined>): RowGutter {
  const raw = env[ROW_GUTTER_ENV_VAR];
  if (raw === undefined || raw.trim() === "") return ROW_GUTTER_DEFAULT;
  const value = raw.trim().toLowerCase();
  if (value === "arrow") return "arrow";
  if (value === "native") return "native";
  if (value === "bare") return "bare";
  throw new Error(
    `${ROW_GUTTER_ENV_VAR} must be "arrow", "native" or "bare" (got ${JSON.stringify(raw)}).`,
  );
}

const envPinned = (() => {
  const raw = process.env[ROW_GUTTER_ENV_VAR];
  return raw !== undefined && raw.trim() !== "";
})();

let current: RowGutter = resolveRowGutter(process.env);

export function getRowGutter(): RowGutter {
  return current;
}

/** Apply a config-driven mode unless the env var is set (tests/CI pin it). */
export function applyConfigRowGutter(mode: RowGutter): RowGutter {
  if (!envPinned) current = mode;
  return current;
}
