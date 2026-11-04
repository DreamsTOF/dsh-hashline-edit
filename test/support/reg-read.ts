import type { SpanProvider } from "../../src/read-expansion/span-expansion.js";
import { resolveReadExpansionMode } from "../../src/read-expansion-config.js";
import { buildFixtureReadTool } from "./fixtures.js";

/**
 * Test-only stand-in for the retired pi `regRead`: registers the dsh read tool on a
 * pi-shaped fake registry so the read-expansion suites keep driving the production tool
 * with an injected span provider.
 */
export function regRead(
  pi: {
    registerTool(tool: any): void;
    on?: (event: string, handler: (event: unknown, ctx: any) => void) => void;
  },
  options?: { spanProvider?: SpanProvider },
): void {
  pi.on?.("session_start", (_event, ctx) => {
    if (ctx?.cwd === undefined || resolveReadExpansionMode(ctx.cwd) === "off") return;
    void options?.spanProvider?.prefetch?.(ctx.cwd);
  });
  pi.registerTool(buildFixtureReadTool(options?.spanProvider));
}
