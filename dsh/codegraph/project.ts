/**
 * Locate the `.codegraph` index a call should query.
 *
 * codegraph prints paths relative to the project root, so every view that serves
 * loaded lines must resolve them against the same root the index was built for. Two
 * rules keep an index from capturing directories that are not its project: the starting
 * directory always qualifies, and an ancestor qualifies only when it is also a
 * repository root (it holds `.git`). Without the boundary a `.codegraph` in the user's
 * home directory would answer for every unrelated directory below it, and without the
 * stop a nested repository would silently be answered by its parent's index.
 *
 * @module dsh-hashline-edit/codegraph/project
 */
import { dirname, join } from "node:path";

import { toCwd } from "../../src/paths.js";
import type { FileIO } from "../contracts.js";

/** The index directory codegraph creates in a project root. */
export const CODEGRAPH_DIR = ".codegraph";

/** The repository marker that bounds the upward walk. */
const REPOSITORY_MARKER = ".git";

/** One project lookup: where to start, or the session directory when absent. */
export interface ProjectLookupRequest {
  /** An explicit project path from the tool call; resolved against `cwd` when relative. */
  readonly requested?: string | undefined;
  /** The session's live working directory. */
  readonly cwd: string;
  /** Caller cancellation. */
  readonly signal?: AbortSignal | undefined;
}

/** The located index root, or the directory the walk started from when none was found. */
export type ProjectLookup =
  | {
      readonly ok: true;
      /** Absolute directory holding the `.codegraph` index. */
      readonly projectPath: string;
      /** Directory levels walked up from the start; 0 means the start itself is the root. */
      readonly distance: number;
    }
  | {
      readonly ok: false;
      /** The absolute directory the walk started from. */ readonly searchedFrom: string;
    };

/**
 * Find the nearest directory this session may treat as its indexed project.
 */
export async function resolveProjectPath(
  io: FileIO,
  request: ProjectLookupRequest,
): Promise<ProjectLookup> {
  const start = toCwd(request.requested ?? ".", request.cwd);
  let directory = start;
  let distance = 0;
  for (;;) {
    request.signal?.throwIfAborted();
    const index = await io.stat(join(directory, CODEGRAPH_DIR), request.signal);
    const repository = await io.stat(join(directory, REPOSITORY_MARKER), request.signal);
    const isRepository = repository !== undefined;
    if (index?.isDirectory === true && (distance === 0 || isRepository)) {
      return { ok: true, projectPath: directory, distance };
    }
    // WHY: an ancestor index without a repository root is not evidence this session's
    // WHY: project lives there, and an index further up does not either — the nearest
    // WHY: repository root ends the search so a parent index cannot answer for a nested
    // WHY: repository.
    if (isRepository) return { ok: false, searchedFrom: start };
    const parent = dirname(directory);
    if (parent === directory) return { ok: false, searchedFrom: start };
    directory = parent;
    distance += 1;
  }
}
