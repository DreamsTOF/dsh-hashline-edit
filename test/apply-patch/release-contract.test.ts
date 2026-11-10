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
}

async function readPackageJson(): Promise<PackageJson> {
  return JSON.parse(await readFile(join(repoRoot, "package.json"), "utf-8")) as PackageJson;
}

describe("apply_patch release contract — spec §10 items 8–10", () => {
  it("declares the 0.2.2-rc.1 host and peer ranges required by the repo convention", async () => {
    const pkg = await readPackageJson();
    expect(pkg.engines?.dsh).toBe(">=0.2.2-rc.1 <0.2.3-0");
    const dshPackages = Object.entries(pkg.devDependencies ?? {}).filter(([name]) =>
      name.startsWith("@deepseek-ai/dsh-"),
    );
    expect(dshPackages.length).toBeGreaterThan(0);
    for (const [name, version] of dshPackages) {
      expect(version, `${name} must target 0.2.2-rc.1`).toBe("0.2.2-rc.1");
      expect(pkg.peerDependencies?.[name], `${name} must be a peer dependency`).toBe(
        ">=0.2.2-rc.1 <0.2.3-0",
      );
    }
    expect(pkg.devDependencies?.["@deepseek-ai/cordis"]).toBe("4.1.0");
    expect(pkg.peerDependencies?.["@deepseek-ai/cordis"]).toBe("~4.1.0");
  });

  it("ships the version recorded as the latest changelog release", async () => {
    const pkg = await readPackageJson();
    const changelog = await readFile(join(repoRoot, "CHANGELOG.md"), "utf-8");
    const released = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((match) => match[1]);
    expect(released[0]).toBe(pkg.version);
  });

  it("ships the apply_patch prompt inline and no retired edit prompt", async () => {
    // WHY the bundled module, not a `prompts/*.md` path: the prose is compiled into the package,
    // WHY so the shipped artifact IS this module. Asserting a markdown path would audit a build
    // WHY input that no longer exists.
    const bundled = await readFile(join(repoRoot, "src", "prompts-bundled.ts"), "utf-8");
    expect(bundled).toContain('"apply-patch.md"');
    expect(bundled).not.toContain('"edit.md"');
  });

  it("documents apply_patch in README and GLOSSARY", async () => {
    const readme = await readFile(join(repoRoot, "README.md"), "utf-8");
    const glossary = await readFile(join(repoRoot, "GLOSSARY.md"), "utf-8");
    expect(readme).toContain("apply_patch");
    expect(glossary).toContain("apply_patch");
  });

  it("removes the edit registration from the dsh host entry", async () => {
    const index = await readFile(join(repoRoot, "dsh", "index.ts"), "utf-8");
    expect(index).not.toContain("buildEditTool");
    expect(index).toContain("buildApplyPatchTool");
  });
  it("keeps the retired edit use case and payload contract out of production source", async () => {
    expect(await pathExists(join(repoRoot, "src", "edit-tool.ts"))).toBe(false);
    expect(await pathExists(join(repoRoot, "src", "payload-contract.ts"))).toBe(false);
    for (const retired of [
      join("src", "mutation-engine", "engine.ts"),
      join("src", "mutation-engine", "index.ts"),
      join("src", "store.ts"),
    ]) {
      expect(await pathExists(join(repoRoot, retired))).toBe(false);
    }
    for (const seam of [
      join("test", "support", "engine.ts"),
      join("test", "support", "engine-index.ts"),
      join("test", "support", "store-memory.ts"),
    ]) {
      expect(await pathExists(join(repoRoot, seam))).toBe(true);
    }
    const srcRoot = join(repoRoot, "src");
    const forbidden = [
      "editToolSchema",
      "EDIT_DESCRIPTION",
      "EDIT_SNIPPET",
      "prepareEditArguments",
      "payload-contract",
    ];
    for (const file of (await readdir(srcRoot, { recursive: true })).filter((name) =>
      name.endsWith(".ts"),
    )) {
      const text = await readFile(join(srcRoot, file), "utf-8");
      for (const token of forbidden) {
        expect(text, file + " still references " + token).not.toContain(token);
      }
    }
  });

  it("keeps the legacy edit seam test-only", async () => {
    expect(await pathExists(join(repoRoot, "test", "support", "dsh-edit-tool.ts"))).toBe(true);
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
