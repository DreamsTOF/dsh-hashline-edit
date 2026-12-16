/**
 * Spec §10 bullets 8–10 — release and cleanup contract.
 *
 * These checks are repository-level rather than tool-level: the host/peer
 * versions the target DSH requires, the released package version, the
 * apply_patch guidance document, and the removal of the retired `edit`
 * surface.
 *
 * @module dsh-hashline-edit/test/apply-patch/release-contract
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { pathExists } from "./acceptance-helpers.js";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

interface PackageJson {
  readonly version?: string;
  readonly engines?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly files?: string[];
}

async function readPackageJson(): Promise<PackageJson> {
  return JSON.parse(await readFile(join(repoRoot, "package.json"), "utf-8")) as PackageJson;
}

describe("apply_patch release contract — spec §10 items 8–10", () => {
  it("declares the host and peer ranges required by the repo convention", async () => {
    const pkg = await readPackageJson();
    expect(pkg.engines?.dsh).toBe(">=0.3.0-alpha.1 <0.4.0-0");
    const dshPackages = Object.entries(pkg.devDependencies ?? {}).filter(([name]) =>
      name.startsWith("@deepseek-ai/dsh-"),
    );
    expect(dshPackages.length).toBeGreaterThan(0);
    for (const [name] of dshPackages) {
      expect(pkg.peerDependencies?.[name], `${name} must be a peer dependency`).toBe(
        ">=0.3.0-alpha.1 <0.4.0-0",
      );
    }
    expect(pkg.peerDependencies?.["@deepseek-ai/cordis"]).toBe("~4.2.0-alpha.4");
  });

  it("ships the version recorded as the latest changelog release", async () => {
    const pkg = await readPackageJson();
    const changelog = await readFile(join(repoRoot, "CHANGELOG.md"), "utf-8");
    const released = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((match) => match[1]);
    expect(released[0]).toBe(pkg.version);
  });

  it("ships the tool prompt markdown and lists prompts/ in the package files", async () => {
    // WHY the `prompts/` tree, not a bundled module: the runtime loaders read the shipped markdown
    // WHY through `src/prompts.ts`, so the markdown IS the served artifact. The package `files` list
    // WHY must include `prompts/` or an installed copy ships no prompt text at all.
    const pkg = await readPackageJson();
    expect(pkg.files ?? []).toContain("prompts");
    for (const name of [
      "read-description.md",
      "read-description-native.md",
      "read-guidelines.md",
      "read-guidelines-native.md",
      "apply-patch.md",
      "apply-patch-native.md",
      "apply-patch-guidelines.md",
      "apply-patch-guidelines-native.md",
      "edit.md",
      "edit-native.md",
      "edit-guidelines.md",
      "edit-guidelines-native.md",
      "rg-guidelines-native.md",
      "write-guidelines.md",
      "write-guidelines-native.md",
    ]) {
      expect(await pathExists(join(repoRoot, "prompts", name)), `prompts/${name} must ship`).toBe(
        true,
      );
    }
  });

  it("documents apply_patch in README and GLOSSARY", async () => {
    const readme = await readFile(join(repoRoot, "README.md"), "utf-8");
    const glossary = await readFile(join(repoRoot, "GLOSSARY.md"), "utf-8");
    expect(readme).toContain("apply_patch");
    expect(glossary).toContain("apply_patch");
  });

  it("mounts both mutation tools from the dsh host entry", async () => {
    const index = await readFile(join(repoRoot, "dsh", "index.ts"), "utf-8");
    expect(index).toContain("buildEditTool");
    expect(index).toContain("buildApplyPatchTool");
  });
  it("keeps the edit use case and payload contract in production source", async () => {
    for (const path of [
      join("src", "edit-tool.ts"),
      join("src", "payload-contract.ts"),
      join("src", "mutation-engine", "engine.ts"),
      join("src", "mutation-result.ts"),
      join("dsh", "tools", "edit.ts"),
    ]) {
      expect(await pathExists(join(repoRoot, path)), `${path} must exist`).toBe(true);
    }
    // WHY: the test seams stay, but as thin re-exports of the production modules — never a
    // WHY: second copy of the logic that could drift from what ships.
    for (const shim of [
      join("test", "support", "edit-use-case.ts"),
      join("test", "support", "payload-contract.ts"),
      join("test", "support", "engine.ts"),
      join("test", "support", "mutation-result.ts"),
      join("test", "support", "engine-index.ts"),
    ]) {
      const text = await readFile(join(repoRoot, shim), "utf-8");
      const lines = text.trim().split("\n");
      expect(lines.length, `${shim} must be a thin re-export`).toBeLessThanOrEqual(2);
      for (const line of lines) expect(line.startsWith("export")).toBe(true);
      expect(text).toContain("src/");
    }
  });

  it("retires the dsh edit test seam now that the adapter ships", async () => {
    expect(await pathExists(join(repoRoot, "test", "support", "dsh-edit-tool.ts"))).toBe(false);
    const index = await readFile(join(repoRoot, "dsh", "index.ts"), "utf-8");
    expect(index).not.toContain("dsh-edit-tool");
    const srcRoot = join(repoRoot, "src");
    for (const file of (await readdir(srcRoot, { recursive: true })).filter((name) =>
      name.endsWith(".ts"),
    )) {
      const text = await readFile(join(srcRoot, file), "utf-8");
      expect(text).not.toContain("dsh-edit-tool");
    }
  });
});
