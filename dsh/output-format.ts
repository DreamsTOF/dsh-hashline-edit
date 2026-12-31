/**
 * The plugin's output format: whether this plugin owns the anchor file surfaces at all.
 *
 * `anchored` (default) mounts the hashline stack: it shadows the host `read`, registers the
 * `edit` / `apply_patch` / `rg` tools, hides the native editors and serves `HASH│content` rows.
 * `native` hands the file editors to the host: the plugin registers none of `read` / `apply_patch`
 * / `edit`, hides no native editor, injects no guidance for them and installs no write/shell
 * hooks, so the host's own `read`, `write`, `edit` and `apply_patch` serve the model unchanged.
 * `rg` is independent of this key: it registers in both formats when its switch is on, keeps
 * the native `grep` hidden, and returns line-numbered text in `native`. The vendored
 * `glob` / `msys_bash` bundle is independent of this key too.
 *
 * @module dsh-hashline-edit/output-format
 */

/** The two supported output formats, in settings-card order. */
export const OUTPUT_FORMATS = ["anchored", "native"] as const;

/** One supported output format. */
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

/** The shipped default: anchors on. */
export const DEFAULT_OUTPUT_FORMAT: OutputFormat = "anchored";

/** Whether a value is one of the supported output formats. */
function isOutputFormat(value: unknown): value is OutputFormat {
  return value === "anchored" || value === "native";
}

/**
 * Read the `outputFormat` config value, unwrapping a host volatile reference when one is passed.
 * Absent, invalid and unreadable values all fall back to the default.
 */
export function outputFormatValue(
  value: unknown,
  fallback: OutputFormat = DEFAULT_OUTPUT_FORMAT,
): OutputFormat {
  if (isOutputFormat(value)) return value;
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { get?: unknown }).get === "function"
  ) {
    try {
      const inner = (value as { get(): unknown }).get();
      return isOutputFormat(inner) ? inner : fallback;
    } catch {
      return fallback;
    }
  }
  return fallback;
}
