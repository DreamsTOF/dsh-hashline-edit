/**
 * The plugin's output format: how every anchor-producing surface renders.
 *
 * `anchored` (default) serves bare `HASH│content` rows and leases them. `native` serves no
 * anchors at all: `read` renders the host's native line-numbered page, the rg / shell / grep
 * views pass through their unanchored output, and `writeAutoRead` appends the native page.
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
