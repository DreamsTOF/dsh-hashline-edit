/**
 * Repeated-write detection and the model-facing batch-call guidance it loads.
 *
 * The guidance text lives in an editable Markdown file (prompts/batching-guidance.md)
 * so wording changes never require a code change. The module imports no host
 * values, so a unit test can drive it with plain objects and a fake agent. The
 * caller owns delivery.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGraph, alignGraph, staticGraphIssues, parallelIssues } from './execution-graph.js';
/** Identity of the guidance in the host message source. */
export const BATCHING_GUIDANCE_ID = 'batching-guidance';
/** Revision of the guidance text; bump it when the wording or the file format changes. */
export const BATCHING_GUIDANCE_REVISION = '22-guidance-v15';
/**
 * Host source kind for guidance delivered as a user-role message.
 *
 * The message keeps `role: 'user'`, so the model still reads it as the
 * instruction that governs the task. The plugin kind is what tells the client
 * this injection is not human input: Chat files an unknown kind under its
 * producer and draws no user bubble for it.
 */
export const BATCHING_GUIDANCE_SOURCE_KIND = 'dsh-compact-batching:guidance';
/** The shipped guidance file, resolved from this module's own location (src or lib). */
const DEFAULT_GUIDANCE_FILE = new URL('../prompts/batching-guidance.md', import.meta.url);
/** Loaded text by absolute location; a failed load caches '' instead of retrying. */
const loaded = new Map();
let warned = false;
/** Report an unreadable guidance file once, never once per agent or call. */
function warnUnavailable(location, error) {
    if (warned)
        return;
    warned = true;
    console.warn('dsh-compact-batching: guidance is unavailable at ' + location + '; guidance is skipped. ' + String(error));
}
/**
 * Load the batch-call guidance from an editable Markdown file.
 * The file is read once per location and cached; an unreadable or empty file
 * yields '' so delivery is skipped instead of failing a tool result.
 * @param filePath - optional override location (absolute path or file URL).
 * @returns the trimmed guidance text, or '' when it cannot be read.
 */
export function loadBatchingGuidance(filePath) {
    let location;
    try {
        location = path.resolve(filePath instanceof URL ? fileURLToPath(filePath)
            : filePath ?? fileURLToPath(DEFAULT_GUIDANCE_FILE));
    }
    catch (error) {
        warnUnavailable(String(filePath), error);
        return '';
    }
    const cached = loaded.get(location);
    if (cached !== undefined)
        return cached;
    try {
        const text = readFileSync(location, 'utf8').trim();
        loaded.set(location, text);
        return text;
    }
    catch (error) {
        loaded.set(location, '');
        warnUnavailable(location, error);
        return '';
    }
}
// Retain the exported constants for host compatibility; no loader lesson is injected.
export const LOAD_SECTION_HEADING = '## Step 3 - load before you call';
export const SANDBOX_SECTION_HEADING = '## Sandbox permissions';
export const LOAD_TABLE_ROW_PREFIX = '';
export const LOAD_PROSE_ANCHOR = '';
// ---- program shape: what one run_code program says about its step ----
/** Legacy compatibility export; no length-based warning threshold. */
export const THIN_CODE_CHARS = 800;
/** The directive every program opens with: its declared operation list. */
export const PLAN_DIRECTIVE = '// plan:';
/**
 * Only the first physical line may carry the plan comment.
 *
 * The rule is what makes the declaration binding: a comment parked further down
 * is written after the step was already decided, so it cannot constrain the step.
 */
/** One dispatch site: dot access or bracket access on `tools`. */
const DISPATCH = /\btools\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*['"]([^'"]+)['"]\s*\])\s*\(/gu;
const BATCHED = /Promise\.all|Promise\.allSettled|\.map\s*\(|for\s*\(|while\s*\(|forEach\s*\(|\[\s*\.\.\./u;
const BRANCHING = /\bif\s*\(|\btry\s*\{|\bswitch\s*\(|\?\s*[^:]{1,80}:/u;
const WAITING = /\bwait\s*:\s*true\b/u;
/** Tools whose call is itself a wait on other work, recognised only at a real dispatch site. */
const WAITING_TOOL = /^(?:wait_agent|job_output)$/u;
const BYPASS = /(?:['"](?:node:)?(?:fs(?:\/promises)?|child_process)['"]|\b(?:fs|child_process)\s*\.\s*(?:readFile(?:Sync)?|writeFile(?:Sync)?|readdir(?:Sync)?|stat(?:Sync)?|mkdir(?:Sync)?|unlink(?:Sync)?|rm(?:Sync)?|createReadStream|createWriteStream|promises|exec(?:Sync)?|execFile(?:Sync)?|spawn(?:Sync)?|fork)\b)/u;
/**
 * Whether one string literal opens in a module-specifier position.
 *
 * A real import of `node:fs` must stay visible to the bypass rule, while the same
 * text inside a message or a comment must not.
 * @param code - the program text.
 * @param open - index of the opening quote.
 * @returns whether the quote follows `from`, `import`, `require(` or `import(`.
 */
function isModuleSpecifier(code, open) {
    let index = open - 1;
    while (index >= 0 && /\s/u.test(code[index]))
        index -= 1;
    if (index < 0)
        return false;
    if (code[index] === '(') {
        index -= 1;
        while (index >= 0 && /\s/u.test(code[index]))
            index -= 1;
        const end = index;
        while (index >= 0 && /[\w$]/u.test(code[index]))
            index -= 1;
        const callee = code.slice(index + 1, end + 1);
        return callee === 'require' || callee === 'import';
    }
    if (!/[\w$]/u.test(code[index]))
        return false;
    const end = index;
    while (index >= 0 && /[\w$]/u.test(code[index]))
        index -= 1;
    const keyword = code.slice(index + 1, end + 1);
    return keyword === 'from' || keyword === 'import';
}
/**
 * Separate executable program text from comments and string bodies.
 *
 * A false bypass is worse than a missed one: a program that only mentions
 * `node:fs` in a comment or a message must not be accused of raw file IO. Module
 * specifiers and template expressions stay readable, so real imports and real
 * `fs.readFileSync(...)` calls still count.
 * @param code - the program text.
 * @returns the comment-free view and the comment-and-string-free view.
 */
function readProgram(code) {
    const comments = code.split('');
    const bare = code.split('');
    const blank = (target, from, to) => {
        for (let index = from; index < to; index += 1) {
            const char = target[index];
            if (char !== '\n' && char !== '\r')
                target[index] = ' ';
        }
    };
    const stringEnd = (open, quote) => {
        let index = open + 1;
        while (index < code.length) {
            const char = code[index];
            if (char === '\\') {
                index += 2;
                continue;
            }
            if (char === quote)
                return index + 1;
            if (char === '\n')
                return index;
            index += 1;
        }
        return code.length;
    };
    const commentEnd = (open, block) => {
        let end;
        if (block) {
            const close = code.indexOf('*/', open + 2);
            end = close === -1 ? code.length : close + 2;
        }
        else {
            end = code.indexOf('\n', open);
            if (end === -1)
                end = code.length;
        }
        blank(comments, open, end);
        blank(bare, open, end);
        return end;
    };
    const quotedEnd = (open, quote) => {
        const end = stringEnd(open, quote);
        if (!isModuleSpecifier(code, open)) {
            const close = end > open && code[end - 1] === quote ? end - 1 : end;
            blank(bare, open + 1, close);
        }
        return end;
    };
    const templateEnd = (open) => {
        let index = open + 1;
        let literal = index;
        while (index < code.length) {
            const char = code[index];
            if (char === '\\') {
                index += 2;
                continue;
            }
            if (char === '\x60') {
                blank(bare, literal, index);
                return index + 1;
            }
            if (char === '$' && code[index + 1] === '{') {
                blank(bare, literal, index);
                index = expressionEnd(index + 2);
                literal = index;
                continue;
            }
            index += 1;
        }
        blank(bare, literal, code.length);
        return code.length;
    };
    const expressionEnd = (open) => {
        let depth = 1;
        let index = open;
        while (index < code.length) {
            const char = code[index];
            if (char === '/' && code[index + 1] === '/') {
                index = commentEnd(index, false);
                continue;
            }
            if (char === '/' && code[index + 1] === '*') {
                index = commentEnd(index, true);
                continue;
            }
            if (char === "'" || char === '"') {
                index = quotedEnd(index, char);
                continue;
            }
            if (char === '\x60') {
                index = templateEnd(index);
                continue;
            }
            if (char === '{')
                depth += 1;
            else if (char === '}' && --depth === 0)
                return index + 1;
            index += 1;
        }
        return code.length;
    };
    let index = 0;
    while (index < code.length) {
        const char = code[index];
        if (char === '/' && code[index + 1] === '/') {
            index = commentEnd(index, false);
            continue;
        }
        if (char === '/' && code[index + 1] === '*') {
            index = commentEnd(index, true);
            continue;
        }
        if (char === "'" || char === '"') {
            index = quotedEnd(index, char);
            continue;
        }
        if (char === '\x60') {
            index = templateEnd(index);
            continue;
        }
        index += 1;
    }
    return { code: comments.join(''), bare: bare.join('') };
}
/**
 * Read the operations a program declared on its first line.
 * @param code - the `run_code` program text.
 * @returns the declared entries; empty when the first line carries no plan comment.
 */
export function parsePlan(code) {
    return parseGraph(code)?.flatMap(phase => phase.map(term => term.label)) ?? [];
}
/**
 * Read the static shape of one program.
 * @param code - the `run_code` program text, or anything that is not a string.
 * @returns the observable features; an absent program has zero of each.
 */
export function analyzeProgram(code, trace, known) {
    if (typeof code !== 'string' || code.length === 0) {
        return { hasFirstLinePlan: false, declaredOperations: 0, dispatchSites: 0, hasBatchingStructure: false,
            hasBranching: false, isWaiting: false, bypassesFileTools: false, chars: 0, issues: [], calledTools: [] };
    }
    const readable = readProgram(code);
    // A commented-out call is not a call: dispatch sites are read from comment-free
    // text, which is also what lets a truly dispatch-free program earn no notice.
    const sites = [...readable.code.matchAll(DISPATCH)].filter(match => readable.bare.slice(match.index, match.index + 5) === 'tools');
    const graph = parseGraph(code);
    const plan = parsePlan(code);
    const names = sites.map(match => match[1] ?? match[2] ?? '');
    const branching = BRANCHING.test(readable.bare);
    const batching = BATCHED.test(readable.bare);
    const indirect = /\btools\s*\[(?!\s*['"])/u.test(readable.bare) || /\b(?:const|let|var)\s+[^=;\n]+\s*=\s*tools\b(?!\s*[.\[])/u.test(readable.bare) || /\btools\s*\?\./u.test(readable.bare) || [...readable.bare.matchAll(/\btools\s*\.\s*[\w$]+/gu)].some(m => !readable.bare.slice(m.index + m[0].length).trimStart().startsWith('('));
    const nested = sites.some((site, i) => {
        const next = sites[i + 1];
        if (!next)
            return false;
        let depth = 1;
        for (let p = site.index + site[0].length; p < next.index; p++) {
            if (readable.bare[p] === '(')
                depth++;
            if (readable.bare[p] === ')' && --depth === 0)
                return false;
        }
        return true;
    });
    const complex = nested || /\.\s*(?:then|catch|finally)\s*\(|\bfunction\b|\b(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s+)?(?:\([^)]*\)|[\w$]+)\s*=>/u.test(readable.bare);
    const awaited = sites.map(match => /\bawait\s*$/u.test(readable.bare.slice(Math.max(0, match.index - 30), match.index)));
    const actual = trace?.complete && !trace.failed ? trace.calls.map(call => call.name) : undefined;
    if (graph) {
        const called = new Set([...names, ...(actual ?? [])]);
        const pool = new Set([...(known ?? []), ...called]);
        const lower = s => s.toLowerCase();
        const pooled = new Set([...pool].map(lower));
        const related = (name, set) => { const l = lower(name); return [...set].filter(tool => lower(tool).startsWith(l + '_') || l.startsWith(lower(tool) + '_')); };
        for (const phase of graph)
            for (const term of phase) {
                if (pooled.has(lower(term.name)))
                    continue;
                let cand = related(term.name, called);
                if (cand.length !== 1)
                    cand = related(term.name, pool);
                if (cand.length === 1)
                    term.name = cand[0];
            }
    }
    const sourceComplex = complex || /\b(?:for\s*(?:await\s*)?\(|while\s*\(|do\s*\{)/u.test(readable.bare);
    // Conditional short circuits, early returns and exceptions may legitimately
    // shorten the outline. A successful trace cannot prove semantic reachability.
    const earlyReturn = sites.some((site, i) => i > 0 && /\breturn\b[^;\n]*(?:;|\n)/u.test(readable.bare.slice(sites[i - 1].index, site.index)));
    const uncertain = indirect || sourceComplex || branching || earlyReturn || /&&|\|\||\?\?|\b(?:throw|break|continue)\b/u.test(readable.bare);
    let issues = [];
    if (graph && !trace?.failed) {
        const withinLimit = graph.reduce((n, p) => n + p.length, 0) <= 64 && (!actual || actual.length <= 128) && names.length <= 128;
        if (withinLimit && !uncertain) {
            const source = staticGraphIssues(graph, names, false);
            if (actual) {
                // A complete match (including repeats) overrides source-only guesses.
                // When both sources show the same missing phase, retain that evidence.
                // Optional phases and genuine zero-target repetitions remain valid.
                const observed = alignGraph(graph, actual, false);
                if (source.length && observed.length) {
                    const missing = source[0].detail.split(', ').filter(phase => observed[0].detail.split(', ').includes(phase));
                    if (missing.length)
                        issues = [{ kind: 'MISSING_EXECUTION_PHASE', detail: missing.join(', ') }];
                }
            }
            else if (!trace || !trace.complete) {
                issues = source;
            }
            // Source direct awaits establish serial dispatch; a complete agreeing trace must
            // confirm it and supply the host scheduling class, without which it is unproven.
            if (actual && !/=>/u.test(readable.bare) && actual.length === names.length && actual.every((name, i) => name === names[i]) && trace.calls.every((call, i) => i === 0 || (trace.calls[i - 1].end !== undefined && trace.calls[i - 1].end < call.start)))
                issues.push(...parallelIssues(graph, names, awaited, trace.calls.map(call => call.parallel === true)));
        }
    }
    const singleRead = actual ? (actual.length === 1 ? actual[0] : undefined) : !trace && !uncertain && !batching && sites.length === 1 ? names[0] : undefined;
    return {
        hasFirstLinePlan: plan.length > 0,
        declaredOperations: plan.length,
        dispatchSites: Math.max(sites.length, trace?.calls.length ?? 0),
        hasBatchingStructure: batching,
        hasBranching: branching,
        // Waiting on an agent or job is a dependency barrier; tool waits count only at a
        // real dispatch site and `wait: true` only in executable code, so comments and
        // strings never exempt a program.
        isWaiting: WAITING.test(readable.bare) || sites.some(match => WAITING_TOOL.test(match[1] ?? match[2] ?? '')),
        // Comments and message text are not file work; module specifiers stay readable
        // so a real import of node:fs still bypasses.
        bypassesFileTools: BYPASS.test(readable.bare),
        bypassApi: BYPASS.exec(readable.bare)?.[0].replace(/['"\s]/gu, ''),
        calledTools: actual ?? names,
        chars: code.length,
        issues,
        narrowRead: graph && !trace?.failed && /^(?:glob|rg|read)$/u.test(singleRead ?? '') && !BYPASS.test(readable.bare) ? singleRead : undefined,
    };
}
export const CATEGORY_PRIORITY = Object.freeze(['BYPASS', 'INVALID_PLAN', 'MISSING_EXECUTION_PHASE', 'SERIAL_READY_PHASES', 'REPEATED_NARROW_ROUNDS']);
export function violationsOf(shape) {
    return { plan: shape.dispatchSites > 0 && !shape.hasFirstLinePlan, bypass: shape.bypassesFileTools,
        shape: shape.dispatchSites > 0 && shape.hasFirstLinePlan && shape.issues.some(issue => issue.kind === 'MISSING_EXECUTION_PHASE' || issue.kind === 'SERIAL_READY_PHASES' || issue.kind === 'REPEATED_NARROW_ROUNDS') };
}
/** Notices travel with the user role, so each one states that it is runtime output, not a new request. */
export const NOTICE_PREFIX = '[PTC runtime notice: automatic, not a user request; continue the current task.]'

// Program-derived text is echoed to the model only in these shapes; anything else uses neutral wording.
const TOOL_NAME = /^[A-Za-z_$][\w$-]{0,63}$/u
const NODE_API = /^[\w$:./]{1,48}$/u
const PHASE_DETAIL = /^phase (\d{1,3}): ([\w$*?+()-]{1,80})$/u

function toolList(names) {
  const unique = [...new Set(names ?? [])].filter(name => TOOL_NAME.test(name))
  if (unique.length === 0 || unique.length > 6) return undefined
  return unique.map(name => '`' + name + '`').join(', ')
}
function phaseList(detail) {
  const phases = (detail ?? '').split(', ').map(entry => PHASE_DETAIL.exec(entry))
  return phases.every(match => match !== null) ? phases.map(match => 'phase ' + match[1] + ' (`' + match[2] + '`)') : []
}

/**
 * Diagnose the previous program and state the rule for later ones; never ask the
 * model to revisit finished work.
 * @param category - the detected defect.
 * @param evidence - facts from the observed program; missing facts yield neutral wording.
 * @returns the notice text, or undefined for an unknown category.
 */
export function noticeText(category, evidence = {}) {
  switch(category) {
    case 'INVALID_PLAN': {
      const called = toolList(evidence.tools)
      return NOTICE_PREFIX + ' Your previous TS program ' + (called === undefined ? 'made SDK calls' : 'called ' + called)
        + ' without a valid `// plan:` comment on its first line. The runtime checks each program against its declared plan; without one it cannot tell whether calls were skipped or needlessly serialized. In later programs, put the plan on line 1, e.g. `// plan: (A+B)>C*`, where A–C are the tools you will call: `>` depends on, `+` runs in parallel, `*` repeats, `?` is conditional, `()` groups.'
    }
    case 'BYPASS': {
      const api = evidence.api !== undefined && NODE_API.test(evidence.api) ? '`' + evidence.api + '`, a' : 'a'
      return NOTICE_PREFIX + ' Your previous TS program used ' + api
        + " direct Node filesystem or process API. Such calls bypass the session's declared tools, so they skip its permission, sandbox and result handling. In later programs, use the declared SDK tools for file and process work."
    }
    case 'MISSING_EXECUTION_PHASE': {
      const phases = phaseList(evidence.detail)
      const skipped = phases.length === 0 ? 'skipped a phase declared in its plan'
        : 'declared ' + phases.join(' and ') + ' in its plan but never executed ' + (phases.length === 1 ? 'it' : 'them')
      return NOTICE_PREFIX + ' Your previous TS program ' + skipped
        + '. A skipped phase produces no results, so later work may rest on incomplete evidence. In later programs, implement every reachable planned phase, or plan only what you will run.'
    }
    case 'SERIAL_READY_PHASES': {
      const phases = phaseList(evidence.detail)
      const where = phases.length === 1 ? ' in ' + phases[0] : evidence.detail === 'independent branches' ? ' across independent branches' : ''
      return NOTICE_PREFIX + ' Your previous TS program awaited independent calls one after another' + where
        + '. Each serial await adds a full call latency without any data dependency. In later programs, start independent calls together and await only real dependencies.'
    }
    case 'REPEATED_NARROW_ROUNDS': {
      const listed = toolList(evidence.tools)
      const ran = listed === undefined ? 'a single SDK call' : listed.includes(',') ? 'a single SDK call (' + listed + ')' : 'a single ' + listed + ' call'
      return NOTICE_PREFIX + ' Your last three TS programs each ran ' + ran
        + '. Every program costs a model round trip, so one-call programs multiply latency. In later programs, batch independent calls and chain follow-ups whose inputs are already determined.'
    }
    default: return undefined
  }
}
/** Same defect is suppressed until compliance; different defects latch separately.
 * One notice at most per observation, reset on a new host turn. */
export function createProgramLatch(_surfaceOf) {
    const states = new WeakMap();
    const fresh = (turn) => ({ turn, armed: new Set(CATEGORY_PRIORITY), streak: 0, narrow: [], sent: new Map() });
    const stateFor = (agent) => { let state = states.get(agent); if (!state) {
        state = fresh(0);
        states.set(agent, state);
    } return state; };
    return {
        noteTurn(agent, turn) {
            const normalised = Number.isSafeInteger(turn) ? turn : 0;
            if (states.get(agent)?.turn !== normalised)
                states.set(agent, fresh(normalised));
        },
        observe(agent, code, trace, known) {
            const state = stateFor(agent), shape = analyzeProgram(code, trace, known), violations = violationsOf(shape);
            // All native single-read types share one streak. Any other program resets it.
            state.streak = shape.narrowRead && !shape.isWaiting && !violations.bypass && !violations.shape ? Math.min(state.streak + 1, 3) : 0;
            state.narrow = state.streak === 0 ? [] : [...state.narrow, shape.narrowRead].slice(-3);
            const defects = new Set();
            if (violations.plan)
                defects.add('INVALID_PLAN');
            if (violations.bypass)
                defects.add('BYPASS');
            if (violations.shape)
                for (const issue of shape.issues) {
                    if (issue.kind === 'MISSING_EXECUTION_PHASE' || issue.kind === 'SERIAL_READY_PHASES')
                        defects.add(issue.kind);
                }
            if (state.streak >= 3)
                defects.add('REPEATED_NARROW_ROUNDS');
            for (const category of CATEGORY_PRIORITY)
                if (!defects.has(category))
                    state.armed.add(category);
            const category = CATEGORY_PRIORITY.find(c => defects.has(c) && state.armed.has(c));
            if (!category)
                return undefined;
            const evidence = category === 'INVALID_PLAN' ? { tools: shape.calledTools } : category === 'BYPASS' ? { api: shape.bypassApi }
                : category === 'REPEATED_NARROW_ROUNDS' ? { tools: state.narrow } : { detail: shape.issues.find(issue => issue.kind === category)?.detail };
            const text = noticeText(category, evidence);
            if (!text)
                return undefined;
            state.armed.delete(category);
            state.sent.set(category, (state.sent.get(category) ?? 0) + 1);
            return { category, turn: state.turn, text };
        },
        isArmed(agent, category) { return stateFor(agent).armed.has(category); },
        stats(agent) {
            const state = stateFor(agent), plan = state.sent.get('INVALID_PLAN') ?? 0, bypass = state.sent.get('BYPASS') ?? 0;
            const shape = (state.sent.get('MISSING_EXECUTION_PHASE') ?? 0) + (state.sent.get('SERIAL_READY_PHASES') ?? 0) + (state.sent.get('REPEATED_NARROW_ROUNDS') ?? 0);
            return { turn: state.turn, plan, bypass, shape, total: plan + bypass + shape };
        },
        interrupt(agent) { const state = states.get(agent); if (state) {
            state.streak = 0;
            state.narrow = [];
        } },
        forget(agent) { states.delete(agent); },
    };
}
