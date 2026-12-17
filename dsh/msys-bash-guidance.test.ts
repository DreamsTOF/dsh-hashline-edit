import { expect, it } from "vitest";

it("teaches notification-first background execution in both served Bash descriptions", async () => {
  const entry = new URL("../vendor/compact-batching/lib/msys-bash.js", import.meta.url);
  const { createMsysBashTool } = await import(entry.href);
  const tool = createMsysBashTool({});
  expect(tool.description).toContain("Await the launch");
  expect(tool.description).toContain("completion notice");
  expect(tool.description).toContain("wait: false");
  expect(tool.description).toContain("wait: true only when a required result blocks");
  expect(tool.parameters.run_in_background.description).toContain("continue other work");
  expect(tool.parameters.run_in_background.description).toContain(
    "Do not wait or poll immediately",
  );
});
