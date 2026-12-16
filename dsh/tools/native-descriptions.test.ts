/**
 * Model-facing description acceptance for the plain-text (`native`) mutation tools.
 *
 * The tool payloads do not branch on `outputFormat`; only the description the model reads does.
 * These cases pin that the native variants present plain-text patching/replacement as the
 * primary path and demote anchored items to "anchors already held".
 *
 * @module dsh-hashline-edit/dsh/tools/native-descriptions.test
 */
import { describe, expect, it } from "vitest";

import type { SandboxController, ToolDependencies } from "../contracts.js";
import { loadP } from "../../src/prompts.js";
import { buildApplyPatchTool } from "./apply-patch.js";
import { buildEditTool } from "./edit.js";

const sandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};

const deps: ToolDependencies = {
  io: {} as ToolDependencies["io"],
  sandbox,
};

type ParameterSpec = { description?: string; oneOf?: { description?: string }[] };

function descriptionOf(spec: ParameterSpec | undefined): string {
  return (
    spec?.description ??
    spec?.oneOf?.find((branch) => typeof branch.description === "string")?.description ??
    ""
  );
}

function parameterDescriptions(tool: { parameters: unknown }): Record<string, string> {
  const parameters = tool.parameters as { properties: Record<string, ParameterSpec> };
  const out: Record<string, string> = {};
  for (const [name, spec] of Object.entries(parameters.properties)) out[name] = descriptionOf(spec);
  return out;
}

function editItemDescriptions(tool: { parameters: unknown }): Record<string, string> {
  const parameters = tool.parameters as {
    properties: { edits: { items: { properties: Record<string, ParameterSpec> } } };
  };
  const out: Record<string, string> = {};
  for (const [name, spec] of Object.entries(parameters.properties.edits.items.properties)) {
    out[name] = descriptionOf(spec);
  }
  return out;
}

describe("apply_patch description — native output format", () => {
  it("describes plain-text fragment hunks and demotes identity hunks", () => {
    const anchored = buildApplyPatchTool(deps);
    const native = buildApplyPatchTool(deps, { outputFormat: "native" });

    expect(anchored.description).toBe(loadP("../prompts/apply-patch.md"));
    expect(native.description).toBe(loadP("../prompts/apply-patch-native.md"));
    expect(native.description).toContain("plain-text fragment hunks");
    expect(native.description).toContain("already holds anchors");
    expect(native.description).not.toContain("every hunk MUST be an identity hunk");
    expect(anchored.description).toContain("every hunk MUST be an identity hunk");

    const nativeInput = parameterDescriptions(native).input ?? "";
    const anchoredInput = parameterDescriptions(anchored).input ?? "";
    expect(nativeInput).toContain("fragment hunks");
    expect(nativeInput).toContain("already holds");
    expect(nativeInput).not.toBe(anchoredInput);
  });
});

describe("edit description — native output format", () => {
  it("describes old_string/new_string as the primary payload", () => {
    const anchored = buildEditTool(deps);
    const native = buildEditTool(deps, { outputFormat: "native" });

    expect(anchored.description).toBe(loadP("../prompts/edit.md"));
    expect(native.description).toBe(loadP("../prompts/edit-native.md"));
    expect(native.description).toContain("plain-text replacement");
    expect(native.description).toContain("old_string");
    expect(native.description).not.toContain("Use the target file's served anchors");
    expect(anchored.description).toContain("served anchors");

    const anchoredParams = editItemDescriptions(anchored);
    const nativeParams = editItemDescriptions(native);
    expect(nativeParams.anchor_from).toContain("prefer old_string/new_string");
    expect(nativeParams.old_string).toContain("primary payload");
    expect(anchoredParams.old_string).toContain("instead of anchor_from+text");
    expect(nativeParams.new_string).toContain("Replacement text for old_string");
  });
});
