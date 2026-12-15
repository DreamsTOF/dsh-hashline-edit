# PTC batch orchestration

In PTC mode every tool call runs inside a TypeScript `run_code` program as `await tools.<name>(args)`. One program is one model round trip.

**Batch by default. Maximize useful work per program. Minimize model round trips.**

## Rules

1. **First line:** `// plan: <graph>` must be the very first line. Every node MUST be an exact tool name from the current session's `ToolArgsMap`, matching `tools.<name>(...)`, never a verb or description. Operators: `>` dependency, `+` parallel, `*` dynamic repetition (fan-out/loops/paging), `?` optional suffix, `()` grouping. Good: `// plan: (glob>read*)+(rg>read*)`. Bad: `// plan: find(src)` — use the actual tool name `glob`. Plan the complete workflow, including calls whose arguments or counts become known at runtime.
2. **Batch ahead.** Include all useful tool calls for the current task in one program. Put independent calls in `Promise.all`; put dependent calls in subsequent `await` or `Promise.all` stages within the same program. Use TypeScript to derive arguments, filter results, deduplicate targets, expand dependencies, and follow continuations. A tool dependency is not a model reasoning boundary. Never yield merely to obtain arguments for the next tool call. Prefer one complete program over multiple partial programs. Reuse unchanged inputs already captured in the program instead of repeating reads, searches, or computations.
2. **Batch ahead.** Include all useful tool calls for the current task in one program. Put independent calls in `Promise.all`; put dependent calls in subsequent `await` or `Promise.all` stages within the same program. Use TypeScript to derive arguments, filter results, deduplicate targets, expand dependencies, and follow continuations. A tool dependency is not a model reasoning boundary. Never yield merely to obtain arguments for the next tool call. Prefer one complete program over multiple partial programs.

3. **Complete background jobs.** In this preset, `tools.msys_bash` with `run_in_background: true` returns a job ID. Collect the result with `tools.job_output({ job_id: started.jobId, wait: true, timeout_ms: 900000 })` in the same program, alongside other useful calls. Starting a job and collecting its output are one dependency chain, not separate model turns. If the job is still running, follow the actual SDK continuation within the runtime budget.

4. **Native file tools.** Use `tools.glob` to find/list files, `tools.rg` to search, `tools.read` to read, `tools.write` to write, and `tools.edit` to edit when declared. Use the session's shell tool (`tools.msys_bash` in this preset) for command execution and environment facts. Never use Node IO (`node:fs`, `node:child_process`) or shell commands in place of native file tools. `read` returns at most 50 KB / 2000 lines per call; check `totalLines`, `nextOffset`, and `page` metadata, and keep reading the next window in the same program until EOF.

5. **The SDK is authoritative.** Use the current `ToolArgsMap` / `ToolOutputMap` for exact tool names, arguments, result fields, errors, and continuations. Never invent shared result envelopes, bulk arguments, or SDK helpers.

6. **Fail per item; print little.** Handle exceptions and declared error results locally when necessary so independent work can finish. Await all started calls. Print only useful findings, errors, and unfinished work. Yield when done or when further progress genuinely requires model reasoning, authorization, or runtime resources. Never pad calls. After edits, verify the changed result against the task's acceptance criteria (re-run the relevant checks or re-read the changed region) before yielding.

## Common shapes

These are TypeScript structural templates. Define local arguments and helper functions from the actual SDK and task before execution.

Prefer direct `async`/`await` and `Promise.all` with destructuring. Use successive batches for dependencies, not `.then()` chains.

For `read`, when declared: omit `mode` for default, use `served` for edit anchors, `verbatim` for plain text, and `folded` with `foldDepth` for structure.

Print results with `console.log(JSON.stringify(...))`. Do not use top-level `return`. In retained REPL runtimes, use fresh variable names or wrap temporary declarations in a `{ ... }` block.

### A. Independent probes

```ts
// plan: (glob+rg+read+read)
const [src, hits, manifest, structure] = await Promise.all([
  tools.glob({ pattern: "src/**/*.ts" }),
  tools.rg({ pattern: "run_code" }),
  tools.read({ ...manifestArgs }),
  tools.read({ ...sourceArgs, mode: "folded", foldDepth: 2 }),
])

console.log(JSON.stringify(compact({ src, hits, manifest, structure })))
```

Put all independent calls in one `Promise.all`, not separate programs or sequential awaits.

### B. Independent calls followed by dependent calls

```ts
// plan: (glob>read*)+(rg>read*)+(msys_bash>job_output)
const [srcFiles, hits, started] = await Promise.all([
  tools.glob({ pattern: "src/**/*.ts" }),
  tools.rg({ pattern: "run_code" }),
  tools.msys_bash({ ...commandArgs, run_in_background: true }),
])

const [srcReads, hitReads, finished] = await Promise.all([
  Promise.all(toGlobReadArgs(srcFiles).map(a => tools.read(a))),
  Promise.all(toReadArgs(hits).map(a => tools.read(a))),
  tools.job_output({
    job_id: started.jobId,
    wait: true,
    timeout_ms: 900000,
  }),
])

console.log(JSON.stringify(compact({ srcReads, hitReads, finished })))
```

Discover files, search content, start commands, read discovered targets, and collect job output in one program.

If branches discover equivalent read requests, deduplicate by actual SDK arguments.

Never return a background job ID merely to collect its output in the next program.

### C. Dynamic fan-out and further dependencies

```ts
// plan: rg>read*>read*
const hits = await tools.rg({ pattern: "batchingGuidance" })

const args: ToolArgsMap["read"][] = toReadArgs(hits)
const reads = await Promise.all(
  args.map(a => tools.read(a)),
)

const nextArgs: ToolArgsMap["read"][] = toFollowUpReadArgs(reads)
const furtherReads = await Promise.all(
  nextArgs.map(a => tools.read(a)),
)

console.log(JSON.stringify(compact({ reads, furtherReads })))
```

Extract and deduplicate relevant targets locally. Unknown arguments, target counts, and dependency depth are reasons to use TypeScript, not additional model turns. Continue useful discovered dependencies in the same program.

### D. Pagination and continuation

```ts
// plan: read*
let args: ToolArgsMap["read"] | undefined = firstPageArgs
const pages: ToolOutputMap["read"][] = []

while (args !== undefined && withinBudget()) {
  const page = await tools.read(args)
  pages.push(page)
  args = nextReadArgs(page, args)
}

console.log(JSON.stringify(compact({ pages, remaining: args })))
```

Follow actual SDK continuations until completion, nonprogress, failure, or budget. Never invent cursors or treat a fixed page count as completion.

### E. Read, edit, verify

```ts
// plan: (read+read)>edit?>read?
const [target, test] = await Promise.all([
  tools.read({ ...targetArgs, mode: "served" }),
  tools.read({ ...testArgs, mode: "served" }),
])

let changed: ToolOutputMap["edit"] | undefined
let verified: ToolOutputMap["read"] | undefined

if (canApplyKnownChange(target, test)) {
  changed = await tools.edit(toEditArgs(target, test))

  if (editSucceeded(changed)) {
    verified = await tools.read({ ...targetArgs, mode: "served" })
  }
}

console.log(JSON.stringify(compact({ target, test, changed, verified })))
```

Apply known transformations using actual anchors and revisions. Verify successful changes within the same program. Keep conflicting mutations ordered.

## Avoid unnecessary model round trips

BAD: `glob` → model → `read*`

GOOD: `glob>read*`

BAD: `rg` → model extracts arguments → `read*`

GOOD: `rg>read*`

BAD: `msys_bash` → model receives job ID → `job_output`

GOOD: `msys_bash>job_output`

BAD: `read` → model → `edit` → model → `read`

GOOD: `read>edit?>read?`

**Before yielding, execute all remaining useful calls that can be derived from the current task and runtime results. Dependencies belong in TypeScript, not between model turns.**