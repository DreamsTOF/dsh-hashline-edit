/**
 * Any tool whose name carries bash or pwsh is the single shell tool; plan labels
 * and runtime call names are compared after this canonicalisation, so a plan
 * written `bash` still matches an OPS `ops_bash` call, and vice versa.
 */
export function canonicalToolName(name) { return /bash|pwsh/iu.test(name) ? 'bash' : /^mcp/iu.test(name) ? 'mcp' : name.toLowerCase() }

/**
 * A term may carry trailing human detail after the tool name, separated by
 * spaces (e.g. bash status). Keep only the leading tool token of each term
 * between structural operators and drop the rest of that term.
 */
function collapseTerms(text) {
    let out = '';
    let i = 0;
    const n = text.length;
    const isSep = ch => ch === ',' || ch === ';' || ch === '|';
    const isStrong = ch => ch === '>' || ch === '+' || ch === '(' || ch === ')';
    while (i < n) {
        const ch = text[i];
        if (/\s/u.test(ch)) { i += 1; continue; }
        if (isStrong(ch) || isSep(ch)) { out += ch; i += 1; continue; }
        const start = i;
        while (i < n && /[A-Za-z0-9_$.\-]/u.test(text[i])) i += 1;
        if (i === start) { i += 1; continue; }
        out += text.slice(start, i);
        while (i < n && /[*~?]/u.test(text[i])) { out += text[i]; i += 1; }
        while (i < n && /[0-9]/u.test(text[i])) { out += text[i]; i += 1; }
        if (i < n && (text[i] === '(' || text[i] === ':' || /\s/u.test(text[i]))) {
            while (i < n) {
                const c = text[i];
                if (c === '>' || c === '+' || c === ')') break;
                if (c === '(') {
                    let depth = 1; i += 1;
                    while (i < n && depth > 0) { if (text[i] === '(') depth += 1; else if (text[i] === ')') depth -= 1; i += 1; }
                    continue;
                }
                i += 1;
            }
        }
    }
    return out;
}

/**
 * Normalise the surface of a plan body before tokenising: full-width ASCII
 * variants (common on CJK input) become half-width, arrows become '>', and ';'
 * becomes a sequential '>'. Whitespace is stripped by the caller.
 */
export function normalizePlanText(raw) {
    const s = raw
        .replace(/[\uFF01-\uFF5E]/gu, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
        .replace(/[→⇒➜➔]|->|=>/gu, '>')
        .replace(/\b(tools|mcp)\s*\.\s*(?=[A-Za-z0-9_$])/giu, '$1.')
        .replace(/\bmcp\s*__\s*(?=[A-Za-z0-9_$])/giu, 'mcp__')
        .replace(/\s*(?:#|\/\/).*$/su, '');
    return collapseTerms(s).replace(/;/gu, '>').replace(/[|,]/gu, '+');
}

// A phase is a single name or a parallel group of names. Deliberately keep the
// grammar small: successive phases for dependencies; * (legacy ~) for repetition.
function parsePhases(code) {
    if (typeof code !== 'string')
        return undefined;
    const line = code.replace(/^\uFEFF/u, '').split(/\r?\n/u, 1)[0] ?? '';
    const body = /^\s*\/\/\s*plan\s*[:：]\s*(.+?)\s*$/u.exec(line)?.[1];
    if (!body || body.length > 65536)
        return undefined;
    const normalized = normalizePlanText(body);
    if (/[A-Za-z0-9_$]\s+[A-Za-z0-9_$]/u.test(normalized))
        return undefined;
    const terms = normalized.replace(/\s+/gu, '').split('>');
    const graph = [];
    for (const raw of terms) {
        const group = raw.startsWith('(') && raw.endsWith(')');
        const parts = (group ? raw.slice(1, -1) : raw).split('+');
        const phase = [];
        for (const part of parts) {
            const match = /^(?:tools\.)?([A-Za-z_$][\w$-]*)([*~?]*)(\d*)$/u.exec(part);
            if (!match)
                return undefined;
            const name = match[1], suffix = match[2] ?? '';
            const repeat = /[*~]/u.test(suffix), optional = suffix.includes('?');
            phase.push({ name, repeat, optional, label: name + (repeat ? '*' : '') + (optional ? '?' : '') });
        }
        graph.push(phase);
    }
    return graph;
}
/** Parentheses may enclose entire chains. + binds more tightly than > to
 * preserve the original unparenthesized shorthand. A sequence joins only the
 * exits and entries of its own operands; sibling branches have no dependency.
 */
export function parseGraph(code) {
    const legacy = parsePhases(code);
    if (legacy)
        return legacy;
    if (typeof code !== 'string')
        return undefined;
    const raw = /^\s*\/\/\s*plan\s*[:：]\s*(.+?)\s*$/u.exec(code.replace(/^\uFEFF/u, '').split(/\r?\n/u, 1)[0] ?? '')?.[1];
    if (!raw || raw.length > 65536)
        return undefined;
    const normalized = normalizePlanText(raw);
    if (/[A-Za-z0-9_$]\s+[A-Za-z0-9_$]/u.test(normalized))
        return undefined;
    const text = normalized.replace(/\s+/gu, '');
    const nodes = [];
    let pos = 0;
    function atom(depth) {
        if (depth > 64)
            throw new Error('plan nesting limit');
        if (text[pos] === '(') {
            pos++;
            const e = sequence(depth + 1);
            if (text[pos++] !== ')')
                throw new Error('group');
            return e;
        }
        const m = /^(?:tools\.)?([A-Za-z_$][\w$-]*)([*~?]*)(\d*)/u.exec(text.slice(pos));
        if (!m)
            throw new Error('term');
        pos += m[0].length;
        const name = m[1], suffix = m[2] ?? '', repeat = /[*~]/u.test(suffix), optional = suffix.includes('?');
        const id = nodes.length;
        nodes.push({ term: { name, repeat, optional, label: name + (repeat ? '*' : '') + (optional ? '?' : '') }, parents: [] });
        return { first: [id], last: [id] };
    }
    function parallel(depth) {
        let result = atom(depth);
        while (text[pos] === '+') {
            pos++;
            const right = atom(depth);
            result.first.push(...right.first);
            result.last.push(...right.last);
        }
        return result;
    }
    function sequence(depth) {
        let result = parallel(depth);
        while (text[pos] === '>') {
            pos++;
            const right = parallel(depth);
            if (nodes.length <= 64)
                for (const id of right.first)
                    nodes[id].parents.push(...result.last);
            result = { first: result.first, last: right.last };
        }
        return result;
    }
    try {
        sequence(0);
        if (pos !== text.length)
            return undefined;
    }
    catch {
        return undefined;
    }
    // Keep flattened terms for compatibility; the actual edges live on dag.
    const graph = nodes.map(n => [n.term]);
    graph.dag = nodes;
    return graph;
}
/** Bounded partial-order witness matching. Each call can satisfy at most one
 * planned node, and a branch can advance without waiting for a sibling. Start
 * order is evidence, not proof of data dependencies. Optional/empty nodes are
 * projected out, preserving dependencies through them. Extra calls are free.
 * If the search is too ambiguous/large, stay silent rather than guess.
 */
function dagIssues(nodes, names, runtime) {
    if (nodes.length > 64 || names.length > 128)
        return [];
    const required = nodes.map(n => !n.term.optional && (!runtime || !n.term.repeat));
    const bit = (i) => 1n << BigInt(i);
    const ancestors = [];
    let full = 0n;
    for (let i = 0; i < nodes.length; i++) {
        let mask = 0n;
        for (const parent of nodes[i].parents)
            mask |= ancestors[parent] | (required[parent] ? bit(parent) : 0n);
        ancestors.push(mask);
        if (required[i])
            full |= bit(i);
    }
    if (full === 0n)
        return [];
    const candidates = new Map();
    nodes.forEach((n, i) => { if (required[i]) {
        const key = canonicalToolName(n.term.name), xs = candidates.get(key) ?? [];
        xs.push(i);
        candidates.set(key, xs);
    } });
    let states = new Set([0n]), work = 0;
    for (const rawName of names) {
        const name = canonicalToolName(rawName);
        const choices = candidates.get(name);
        if (!choices)
            continue;
        const next = new Set(states);
        for (const state of states)
            for (const i of choices) {
                if (++work > 250000)
                    return [];
                if ((state & bit(i)) !== 0n || (state & ancestors[i]) !== ancestors[i])
                    continue;
                const matched = state | bit(i);
                if (matched === full)
                    return [];
                next.add(matched);
                if (next.size > 8192)
                    return [];
            }
        states = next;
    }
    // An unmatched descendant might merely be blocked by its missing predecessor.
    // Report the first absent frontier of the most complete witness, deterministically.
    const count = (x) => { let n = 0; while (x) {
        x &= x - 1n;
        n++;
    } return n; };
    let best = 0n, bestCount = -1;
    for (const state of states) {
        const n = count(state);
        if (n > bestCount || (n === bestCount && state < best)) {
            best = state;
            bestCount = n;
        }
    }
    const missing = nodes.flatMap((node, i) => required[i] && (best & bit(i)) === 0n && (best & ancestors[i]) === ancestors[i] ? [`branch node ${i + 1}: ${node.term.label}`] : []);
    return missing.length ? [{ kind: 'MISSING_EXECUTION_PHASE', detail: missing.slice(0, 4).join(', ') }] : [];
}
function matchGraph(graph, names, runtime) {
    if (names.length > 128 || graph.reduce((n, p) => n + p.length, 0) > 64)
        return undefined;
    let states = new Map([[0, { cost: 0, missing: [], missingFixed: 0, missingEarly: 0, extra: 0, spans: [] }]]);
    for (let phaseIndex = 0; phaseIndex < graph.length; phaseIndex++) {
        const phase = graph[phaseIndex];
        const requirements = new Map();
        for (const term of phase) {
            const key = canonicalToolName(term.name), entry = requirements.get(key) ?? { min: 0, max: 0, labels: [] };
            if (!term.optional && (!runtime || !term.repeat)) {
                entry.min++;
                entry.labels.push(term);
            }
            entry.max = term.repeat ? Infinity : entry.max + 1;
            requirements.set(key, entry);
        }
        for (const req of requirements.values())
            req.labels.sort((a, b) => Number(a.repeat || a.optional) - Number(b.repeat || b.optional));
        const next = new Map();
        for (const [start, prior] of states) {
            const counts = new Map();
            let extra = 0;
            for (let end = start; end <= names.length; end++) {
                if (end > start) {
                    const name = canonicalToolName(names[end - 1]), count = (counts.get(name) ?? 0) + 1;
                    counts.set(name, count);
                    if (count > (requirements.get(name)?.max ?? 0))
                        extra++;
                }
                const missing = [];
                let missingFixed = prior.missingFixed;
                for (const [name, req] of requirements) {
                    const count = counts.get(name) ?? 0;
                    // Consume fixed members first when the same name occurs within a group.
                    for (let i = count; i < req.min; i++) {
                        const term = req.labels[i];
                        missing.push(`phase ${phaseIndex + 1}: ${term?.label ?? name}`);
                        if (term && !term.repeat && !term.optional)
                            missingFixed++;
                    }
                }
                const cost = prior.cost + missing.length;
                const prev = next.get(end);
                const missingEarly = prior.missingEarly + missing.length * (graph.length - phaseIndex);
                // Never trade a missing planned member for fewer extra calls. Prefer
                // fixed and earlier phases on ambiguity; extras only break remaining ties.
                const totalExtra = prior.extra + extra;
                if (!prev || cost < prev.cost || (cost === prev.cost && (missingFixed < prev.missingFixed || (missingFixed === prev.missingFixed && (missingEarly < prev.missingEarly || (missingEarly === prev.missingEarly && totalExtra < prev.extra)))))) {
                    next.set(end, { cost, missing: [...prior.missing, ...missing], missingFixed, missingEarly, extra: prior.extra + extra, spans: [...prior.spans, [start, end]] });
                }
            }
        }
        states = next;
    }
    return states.get(names.length);
}
export function alignGraph(graph, names, runtime) {
    if (graph.dag)
        return dagIssues(graph.dag, names, runtime);
    const best = matchGraph(graph, names, runtime);
    if (!best || !best.missing.length)
        return [];
    // Bound model-facing data; the names originate in the validated plan grammar.
    return [{ kind: 'MISSING_EXECUTION_PHASE', detail: best.missing.slice(0, 4).join(', ') }];
}
/** Source order is only trustworthy for straightforward direct-call programs. */
export function staticGraphIssues(graph, names, complex) {
    return complex ? [] : alignGraph(graph, names, false);
}
/**
 * A hand-off call returns while the work it starts keeps running elsewhere:
 * `subagent` and `subagent_fork` answer with an activation, and the child runs
 * in the background. Awaiting two of them in sequence delays only the
 * hand-shake, never the work, so such a pair cannot cost the full call latency
 * the notice claims and never proves a defect.
 */
const HANDOFF_TOOL = /^(?:subagent|subagent_fork)$/iu;
const handoff = name => HANDOFF_TOOL.test(name);
/** Detect declared parallel phases written as consecutive direct awaits. Only
 * unambiguous phase alignment and direct awaited call sites count; eager promises and
 * helper-based scheduling are not accused. A pair counts as serial only when the host
 * could have overlapped both calls: an exclusive (e.g. mutating) call runs alone anyway,
 * and a hand-off call costs only its hand-shake rather than the work it starts.
 * @param parallel - host scheduling class per call, aligned with `names`.
 */
export function parallelIssues(graph, names, awaited, parallel) {
    // Only a completely direct serial program and a fully matched, fixed DAG
    // can establish serial dispatch in independent branches from source order.
    if (graph.dag) {
        const nodes = graph.dag;
        if (nodes.length > 12 || names.length > 128 || nodes.some(n => n.term.repeat || n.term.optional) || !awaited.every(Boolean) || names.length !== nodes.length)
            return [];
        if (dagIssues(nodes, names, false).length)
            return [];
        const ancestors = [];
        for (let i = 0; i < nodes.length; i++) {
            const prior = new Set();
            for (const parent of nodes[i].parents) {
                prior.add(parent);
                for (const ancestor of ancestors[parent])
                    prior.add(ancestor);
            }
            ancestors.push(prior);
            for (let j = 0; j < i; j++)
                if (!prior.has(j) && parallel[i] && parallel[j] && !handoff(names[i]) && !handoff(names[j]))
                    return [{ kind: 'SERIAL_READY_PHASES', detail: 'independent branches' }];
        }
        return [];
    }
    const match = matchGraph(graph, names, false);
    if (!match || match.cost !== 0)
        return [];
    for (let i = 0; i < graph.length; i++) {
        const phase = graph[i], [start, end] = match.spans[i];
        if (phase.length > 1 && phase.every(t => !t.repeat && !t.optional) && end - start >= phase.length && awaited.slice(start, end).every(Boolean)) {
            const overlappable = names.slice(start, end).filter((name, k) => parallel[start + k] && !handoff(name));
            if (overlappable.length >= 2)
                return [{ kind: 'SERIAL_READY_PHASES', detail: `phase ${i + 1}: ${overlappable.join('+')}` }];
        }
    }
    return [];
}
/**
 * Collect the sub-call trace of one root `run_code` program. Only the facts
 * the corrective notices need are kept: call name, start order, completion and
 * failure.
 *
 * Deliberately no wall-clock timing, counters or aggregates: a clock read per
 * sub-call is hook overhead on every tool call, and no notice uses durations.
 */
export function createExecutionObserver() {
    const active = new Map();
    const start = (exec, parallel = false) => {
        if (exec.token === undefined || exec.token === null)
            return;
        if (exec.name === 'run_code' && exec.parent === undefined) {
            if (active.size >= 8)
                active.delete(active.keys().next().value);
            active.set(exec.token, { trace: { calls: [], failed: false, complete: true }, ids: new Map(), rootCallId: exec.rootCallId, clock: 0 });
            return;
        }
        const root = active.get(exec.parent);
        if (!root || root.rootCallId !== exec.rootCallId || root.ids.has(exec.token))
            return;
        if (root.ids.size >= 2048) {
            root.trace.complete = false;
            return;
        }
        const observed = {};
        if (root.trace.calls.length < 128) {
            const call = { name: exec.name, start: ++root.clock, parallel };
            root.trace.calls.push(call);
            observed.trace = call;
        }
        else
            root.trace.complete = false;
        root.ids.set(exec.token, observed);
    };
    const finish = (exec, failed = false) => {
        const root = active.get(exec.parent), call = root?.ids.get(exec.token);
        if (!root || !call || root.rootCallId !== exec.rootCallId)
            return;
        if (call.trace && call.trace.end === undefined)
            call.trace.end = ++root.clock;
        if ((failed || exec.signal?.aborted) && !call.failed) {
            call.failed = true;
            root.trace.failed = true;
            if (call.trace)
                call.trace.failed = true;
        }
    };
    function takeReport(exec) {
        const root = active.get(exec.token);
        if (!root || root.rootCallId !== exec.rootCallId)
            return undefined;
        active.delete(exec.token);
        root.trace.complete &&= root.trace.calls.every(c => c.end !== undefined);
        return root.trace.calls.length ? root.trace : undefined;
    }
    return { start, finish, takeReport, take(exec) { return takeReport(exec); }, clear() { active.clear(); } };
}
