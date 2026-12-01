/**
 * Shared harness for the apply_patch v4 black-box acceptance suite (A5).
 *
 * The suite drives the frozen public seam `createApplyPatchTool()` from
 * `src/apply-patch/tool.ts` against real temp files and the real hash store.
 * Identity-mode anchors are served through the production `read` tool
 * (`dsh/tools/read.ts`) so those cases cross the same served-session state the
 * host uses. No product module is stubbed or reimplemented here.
 *
 * @module dsh-hashline-edit/test/apply-patch/helpers
 */
import { mkdtemp, readdir, readFile, stat as fsStat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";

import type { FileIO, SandboxController } from "../../dsh/contracts.js";
import { buildReadTool } from "../../dsh/tools/read.js";
import { createApplyPatchTool, type ApplyPatchTool } from "../../src/apply-patch/tool.js";
import type { ApplyPatchContext, ApplyPatchToolResult } from "../../src/apply-patch/types.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";

/** The local byte-oriented FileIO the dsh read tool consumes (same shape as its own tests). */
export const nodeFileIO: FileIO = {
  async read(path, signal) {
    signal?.throwIfAborted();
    return new Uint8Array(await readFile(path));
  },
  async write(path, data, signal) {
    signal?.throwIfAborted();
    await writeFile(path, data);
  },
  async stat(path, signal) {
    signal?.throwIfAborted();
    try {
      const info = await fsStat(path);
      return {
        path,
        size: info.size,
        mtimeMs: info.mtimeMs,
        mode: info.mode,
        isFile: info.isFile(),
        isDirectory: info.isDirectory(),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  },
  async readdir(path, signal) {
    signal?.throwIfAborted();
    return (await readdir(path)).sort();
  },
};

/** A non-confining sandbox controller: the acceptance suite never exercises escalation. */
export const permissiveSandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};

/** The production dsh read tool over the same store/session the apply_patch use case reads. */
export const readTool = buildReadTool({ io: nodeFileIO, sandbox: permissiveSandbox });

/** A `HASH│content` row parsed from a served block. */
export interface AnchorRow {
  readonly hash: string;
  readonly content: string;
}

const ANCHOR_ROW = new RegExp(
  `^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?([A-Za-z0-9]{${HASH_LEN}})│(.*)$`,
  "u",
);

/** Every anchored row in a served block, in order; chrome lines are ignored. */
export function anchorRows(text: string): AnchorRow[] {
  const rows: AnchorRow[] = [];
  for (const line of text.split("\n")) {
    const match = ANCHOR_ROW.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      rows.push({ hash: match[1], content: match[2] });
    }
  }
  return rows;
}

let sessionCounter = 0;

/** A dsh run context carrying the facts `resolveToolContext` resolves. */
export interface SessionExec {
  readonly exec: ToolRunContext;
  readonly sessionKey: string;
}

/**
 * Build a dsh execution context around one live working directory and session id.
 * @param cwd - the live working directory (and session header cwd).
 * @param sessionKey - explicit session id, or a generated unique one.
 */
export function makeExec(cwd: string, sessionKey?: string): SessionExec {
  sessionCounter += 1;
  const key = sessionKey ?? `ap4-acceptance-session-${sessionCounter}`;
  const session = { header: { cwd } };
  const agent = {
    id: key,
    session,
    ctx: {
      get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined),
    },
  };
  const exec = {
    callId: `call-${key}`,
    name: "read",
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext;
  return { exec, sessionKey: key };
}

/** The apply_patch use-case context for one live directory + session. */
export function makeApplyContext(cwd: string, sessionKey: string): ApplyPatchContext {
  return { cwd, sessionKey };
}

/** Build one fresh apply_patch use case over the real engine/store. */
export function makeApplyPatchTool(): ApplyPatchTool {
  return createApplyPatchTool();
}

/** Serve every row of one file to a session through the production read tool. */
export async function serveFile(
  cwd: string,
  sessionKey: string,
  file: string,
): Promise<AnchorRow[]> {
  const { exec } = makeExec(cwd, sessionKey);
  const result = (await readTool.execute({ path: file }, exec)) as { readonly text?: string };
  return anchorRows(result.text ?? "");
}

/** Create one isolated temp workspace directory. */
export async function makeWorkspace(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/** Whether a path exists (files and directories alike). */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await fsStat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** A recursive byte snapshot of one directory: relative POSIX path -> base64 bytes. */
export async function snapshotTree(root: string): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolutePath = join(dir, entry.name);
      if (entry.isDirectory()) {
        snapshot[`${relative(root, absolutePath).replaceAll("\\", "/")}/`] = "<dir>";
        await walk(absolutePath);
      } else if (entry.isFile()) {
        snapshot[relative(root, absolutePath).replaceAll("\\", "/")] = (
          await readFile(absolutePath)
        ).toString("base64");
      }
    }
  };
  await walk(root);
  return snapshot;
}

/** One captured apply_patch refusal. */
export interface Refusal {
  readonly code: string;
  readonly message: string;
  readonly servedBlock: string;
  /** Message plus the separately carried served block, whichever surface the seam used. */
  readonly text: string;
}

const RENDERED_CODE = /\[(E_[A-Z0-9_]+)\]/u;

/** The served-block text carried by a rejected \`details\` payload, when present. */
function servedTextOf(details: unknown): string {
  if (typeof details !== "object" || details === null) return "";
  const blocks = (details as { servedByPath?: unknown }).servedByPath;
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((block) =>
      typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "",
    )
    .filter((text) => text !== "")
    .join("\n\n");
}

/**
 * Run one call that must be refused and return the typed failure facts.
 *
 * Both rejection surfaces in the frozen contracts are accepted: a thrown
 * \`DomainError\` (the original tool-seam contract) and the rendered
 * \`{ ...content, isError: true }\` envelope used by the transaction-lane
 * implementation. The assertions downstream read the same code/message/served
 * facts either way.
 *
 * @param run - the call under test.
 */
export async function captureRefusal(run: () => Promise<unknown>): Promise<Refusal> {
  let outcome: unknown;
  try {
    outcome = await run();
  } catch (error) {
    const fields = error as { code?: unknown; message?: unknown; servedBlock?: unknown };
    const message = typeof fields.message === "string" ? fields.message : String(error);
    const servedBlock = typeof fields.servedBlock === "string" ? fields.servedBlock : "";
    const code =
      typeof fields.code === "string" ? fields.code : (RENDERED_CODE.exec(message)?.[1] ?? "");
    return {
      code,
      message,
      servedBlock,
      text: servedBlock === "" ? message : `${message}\n${servedBlock}`,
    };
  }
  const result = outcome as {
    isError?: unknown;
    content?: unknown;
    details?: unknown;
  };
  if (typeof result === "object" && result !== null && result.isError === true) {
    const content = Array.isArray(result.content) ? result.content : [];
    const message = content
      .map((block) =>
        typeof (block as { text?: unknown }).text === "string"
          ? (block as { text: string }).text
          : "",
      )
      .filter((text) => text !== "")
      .join("\n");
    const servedBlock = servedTextOf(result.details);
    return {
      code: RENDERED_CODE.exec(message)?.[1] ?? "",
      message,
      servedBlock,
      text: servedBlock === "" ? message : `${message}\n${servedBlock}`,
    };
  }
  throw new Error("expected the apply_patch call to be refused, but it committed");
}

/** The served block one successful result carries for a file. */
export function servedBlockFor(
  result: ApplyPatchToolResult,
  path: string,
): ApplyPatchToolResult["details"]["servedByPath"][number] {
  const block = result.details.servedByPath.find((entry) => entry.path === path);
  if (block === undefined) {
    throw new Error(
      `result has no served block for ${path}; blocks: ${result.details.servedByPath
        .map((entry) => entry.path)
        .join(", ")}`,
    );
  }
  return block;
}

/** The one-line text of every content block, joined the way the model reads it. */
export function resultText(result: ApplyPatchToolResult): string {
  return result.content.map((block) => block.text).join("\n");
}
