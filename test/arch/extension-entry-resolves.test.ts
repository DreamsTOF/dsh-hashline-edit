import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, it, expect } from "vitest";

// WHY: the dsh loader resolves the package through `main`/`exports` in the profile's
// node_modules. A declared entry that is missing on disk is dropped silently, so the
// failure looks like "tools did not register". The guards below are the ones a manifest
// alone cannot express: the artifact must exist, be inside the published file list, be
// gitignored, and be built before the suite that asserts it.
//
// WHY: ADR-0027 keeps the built entry out of version control on every install surface,
// so a fresh checkout has no file to assert on. The test builds it (exists -> no-op)
// instead of requiring a prebuilt tree; `execFileSync` throws on a failed build, so a
// broken build fails the suite rather than the assertion.
const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
  name?: string;
  version?: string;
  files?: string[];
  main?: string;
  types?: string;
  scripts?: Record<string, string>;
  dsh?: { bundle?: { patch?: string } };
};

const entries = pkg.main === undefined ? [] : [pkg.main.replace(/^\.\//, "")];
const typesEntry = pkg.types?.replace(/^\.\//, "");
const bundlePatch = pkg.dsh?.bundle?.patch?.replace(/^\.\//, "");
const hasGitCheckout = existsSync(".git");

const isCoveredByFiles = (path: string, patterns: string[]): boolean => {
  let covered = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    const target = negated ? pattern.slice(1) : pattern;
    if (path === target || path.startsWith(`${target}/`)) covered = !negated;
  }
  return covered;
};

const isIgnoredByGit = (path: string): boolean => {
  try {
    execFileSync("git", ["check-ignore", "-q", path], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

beforeAll(() => {
  for (const entry of entries) {
    if (!existsSync(join(process.cwd(), entry))) {
      execFileSync("node", ["scripts/build-dsh.mjs"], { stdio: "inherit" });
    }
  }
});

describe("dsh entry is installable from the local package", () => {
  it("names the dsh package", () => {
    expect(pkg.name).toBe("dsh-hashline-edit");
    // WHY: this test owns the package identity, not the number; an exact version here fails every
    // WHY: release. The shape is pinned instead — `npm publish` and the git tag carry the version.
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u);
  });

  it("declares the dsh bundle patch and a single entry", () => {
    expect(bundlePatch).toBe("cordis.patch.yml");
    expect(entries).toHaveLength(1);
  });

  it("mounts the plugin row from the bundle patch", () => {
    const patch = readFileSync(bundlePatch ?? "", "utf8");
    expect(patch).toContain("insert:");
    expect(patch).toContain("id: dsh-hashline-edit");
    expect(patch).toContain("name: dsh-hashline-edit");
  });

  it("points main and types at the build output", () => {
    expect(entries[0]).toBe("lib/index.js");
    expect(typesEntry).toBe("lib/types/dsh/index.d.ts");
  });

  it("entry and types exist relative to the package root", () => {
    for (const artifact of entries) {
      expect(existsSync(join(process.cwd(), artifact)), `${artifact} is missing on disk`).toBe(
        true,
      );
    }
    expect(typesEntry).toBeDefined();
    expect(existsSync(join(process.cwd(), typesEntry ?? "")), `${typesEntry} is missing`).toBe(
      true,
    );
  });

  it("entry, types and patch are inside the npm files whitelist", () => {
    // WHY "prompts": the runtime loaders read the shipped markdown through `src/prompts.ts`, so
    // WHY the markdown IS the served prompt text; omitting it from `files` lets an installed copy
    // WHY ship with no prompts at all.
    const paths = [...entries, bundlePatch ?? ""];
    if (typesEntry !== undefined) paths.push(typesEntry);
    paths.push("prompts/read-description.md", "prompts/write-guidelines.md");
    for (const path of paths) {
      expect(
        isCoveredByFiles(path, pkg.files ?? []),
        `${path} is excluded from the published tarball`,
      ).toBe(true);
    }
  });

  it("entry is the built bundle, not the TypeScript source", () => {
    for (const entry of entries) {
      expect(entry.endsWith(".ts"), `${entry} is source; the artifact is the only entry`).toBe(
        false,
      );
    }
  });

  it.skipIf(!hasGitCheckout)("entry is gitignored, so a build must produce it", () => {
    for (const entry of entries) {
      expect(
        isIgnoredByGit(entry),
        `${entry} is tracked — a build artifact in every diff is what ADR-0027 rejects`,
      ).toBe(true);
    }
  });

  it("build and prepack run the dsh build, and neither swallows a failure", () => {
    const build = pkg.scripts?.build ?? "";
    const prepack = pkg.scripts?.prepack ?? "";
    expect(build).toContain("build-dsh.mjs");
    expect(prepack).toContain("build-dsh.mjs");
    expect(build).not.toContain("|| true");
    expect(prepack).not.toContain("|| true");
  });

  it("prepublishOnly builds the entry before running the suite that asserts it", () => {
    const prepublishOnly = pkg.scripts?.prepublishOnly ?? "";
    const buildAt = prepublishOnly.indexOf("build-dsh.mjs");
    const testAt = prepublishOnly.indexOf("test");
    expect(buildAt, "prepublishOnly never builds lib/index.js").toBeGreaterThanOrEqual(0);
    expect(testAt, "prepublishOnly never runs the test suite").toBeGreaterThanOrEqual(0);
    expect(
      buildAt,
      "prepublishOnly runs tests before the entry is built; publishing from a clean tree fails",
    ).toBeLessThan(testAt);
  });
});
