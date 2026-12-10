import { resolvePricing, computeCost } from '../pricing.js';
// The agent trace protocol, as a pure line parser shared by every transport
// (local stdout = JSONL, HTTP body = NDJSON). It turns one text line into zero or
// more Chunks and never throws: a line that is not JSON with a KNOWN `type` is an
// output token, exactly as bare stdout lines were before agents existed. This is
// the one file that owns the protocol's rules, so the adapters stay thin.
//
// See docs/agent-protocol.md for the wire format.
const KNOWN_TYPES = new Set(['step', 'tool', 'model', 'token', 'reasoning', 'error', 'done']);
const MAX_DEPTH = 3;
const DEFAULT_PAYLOAD_CAP = 8 * 1024;
// Fields the parser reads directly; everything else on a line is folded into the
// stored payload so an agent can attach arbitrary context without losing it.
const RESERVED = new Set([
    'type', 'id', 'parent', 'parentId', 'kind', 'name', 'ms', 'usage', 'cost',
    'scope', 'isError', 'is_error',
]);
function num(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}
function str(v) {
    return typeof v === 'string' ? v : null;
}
function usageTokens(u) {
    if (!u || typeof u !== 'object')
        return {};
    const o = u;
    return {
        inputTokens: num(o.inputTokens) ?? num(o.input_tokens) ?? undefined,
        outputTokens: num(o.outputTokens) ?? num(o.output_tokens) ?? undefined,
        reasoningTokens: num(o.reasoningTokens) ?? num(o.reasoning_tokens) ?? undefined,
    };
}
export function agentDone(rawUsage) {
    const reported = usageTokens(rawUsage);
    const missingUsage = ['inputTokens', 'outputTokens'].filter(key => reported[key] === undefined);
    return {
        type: 'done',
        usage: { inputTokens: reported.inputTokens ?? 0, outputTokens: reported.outputTokens ?? 0,
            ...(reported.reasoningTokens !== undefined ? { reasoningTokens: reported.reasoningTokens } : {}) },
        ...(missingUsage.length ? { missingUsage } : {}),
    };
}
function stepKind(type, rawKind) {
    if (type === 'tool')
        return 'tool';
    if (type === 'model')
        return 'model';
    const k = str(rawKind);
    const allowed = ['step', 'think', 'plan', 'tool', 'model', 'retry', 'error', 'answer'];
    return (k && allowed.includes(k) ? k : 'step');
}
// The step's payload is every non-reserved field on the line (args, result,
// output, …), JSON-encoded, capped at the byte limit with the truncation flagged
// rather than silently cut.
function buildPayload(raw, capBytes) {
    const extra = {};
    for (const [k, v] of Object.entries(raw)) {
        if (!RESERVED.has(k) && v !== undefined)
            extra[k] = v;
    }
    if (Object.keys(extra).length === 0)
        return { payload: null, truncated: false };
    let json;
    try {
        json = JSON.stringify(extra);
    }
    catch {
        return { payload: null, truncated: false };
    }
    const bytes = Buffer.byteLength(json, 'utf-8');
    if (bytes <= capBytes)
        return { payload: json, truncated: false };
    // Cut on a character boundary at or under the cap, then flag it.
    let cut = json.slice(0, capBytes);
    while (Buffer.byteLength(cut, 'utf-8') > capBytes)
        cut = cut.slice(0, -1);
    return { payload: cut, truncated: true };
}
export function createTraceParser(opts = {}) {
    const cap = opts.payloadCapBytes ?? DEFAULT_PAYLOAD_CAP;
    const warnings = [];
    const seen = new Set();
    const toolIds = new Set();
    const depthById = new Map();
    const parentById = new Map();
    let order = 0;
    const asToken = (line) => [{ type: 'token', text: line + '\n' }];
    // Assign a unique id, then resolve the parent to an EARLIER id — a forward or
    // unknown ref is dropped to null with a warning, never fatal. Nesting past
    // MAX_DEPTH is flattened by reparenting onto the nearest allowed ancestor.
    const place = (rawId, rawParent) => {
        let id = str(rawId) ?? `s${order}`;
        if (seen.has(id)) {
            warnings.push(`duplicate step id "${id}" — reassigned`);
            let n = 2;
            while (seen.has(`${id}#${n}`))
                n++;
            id = `${id}#${n}`;
        }
        seen.add(id);
        let parent = rawParent == null ? null : str(rawParent);
        if (parent != null && !depthById.has(parent)) {
            warnings.push(`step "${id}" references unknown/forward parent "${parent}" — dropped`);
            parent = null;
        }
        let depth = parent == null ? 0 : (depthById.get(parent) ?? 0) + 1;
        while (depth > MAX_DEPTH && parent != null) {
            parent = parentById.get(parent) ?? null;
            depth = parent == null ? 0 : (depthById.get(parent) ?? 0) + 1;
        }
        if (depth > MAX_DEPTH)
            depth = MAX_DEPTH;
        depthById.set(id, depth);
        parentById.set(id, parent);
        return { id, parentId: parent };
    };
    const push = (line) => {
        if (line.length === 0)
            return [];
        let raw;
        try {
            const parsed = JSON.parse(line);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
                return asToken(line);
            raw = parsed;
        }
        catch {
            return asToken(line);
        }
        const type = str(raw.type);
        if (!type || !KNOWN_TYPES.has(type))
            return asToken(line);
        order++;
        if (type === 'token')
            return [{ type: 'token', text: str(raw.text) ?? '' }];
        if (type === 'reasoning')
            return [{ type: 'reasoning', text: str(raw.text) ?? '' }];
        if (type === 'done') {
            const done = agentDone(raw.usage);
            if (raw.cancellation === 'supported' || raw.cancellation === 'unsupported')
                done.cancellation = raw.cancellation;
            return [done];
        }
        if (type === 'error') {
            const scope = str(raw.scope) ?? 'agent';
            const message = str(raw.name) ?? str(raw.text) ?? 'agent reported an error';
            // A tool-scope error is recoverable: it becomes a trace step, not a fatal
            // chunk, so the run keeps going and the trajectory records the failure.
            if (scope === 'tool') {
                const toolId = str(raw.id);
                const matchingTool = toolId !== null && toolIds.has(toolId) ? toolId : null;
                const { id, parentId } = place(matchingTool === null ? raw.id : null, raw.parent ?? raw.parentId ?? matchingTool);
                const { payload, truncated } = buildPayload(raw, cap);
                const step = {
                    id, parentId, kind: 'error', errorScope: 'tool', name: message, ms: num(raw.ms),
                    inputTokens: null, outputTokens: null, cost: null,
                    payload, payloadTruncated: truncated, isError: true,
                };
                return [{ type: 'step', step }];
            }
            return [{ type: 'error', message, scope }];
        }
        // step | tool | model → a stored trajectory node.
        const { id, parentId } = place(raw.id, raw.parent ?? raw.parentId);
        const u = usageTokens(raw.usage);
        const { payload, truncated } = buildPayload(raw, cap);
        const isError = raw.isError === true || raw.is_error === true;
        const kind = stepKind(type, raw.kind);
        if (kind === 'tool')
            toolIds.add(id);
        const model = str(raw.model) ?? str(raw.name) ?? opts.model;
        const reported = num(raw.cost);
        const cost = reported ?? (kind === 'model' && model
            ? computeCost(resolvePricing(model, opts.pricingOverrides), u.inputTokens ?? null, u.outputTokens ?? null)
            : null);
        const step = {
            id,
            parentId,
            kind,
            name: str(raw.name) ?? (kind === 'model' ? model ?? null : null),
            ms: num(raw.ms),
            inputTokens: u.inputTokens ?? null,
            outputTokens: u.outputTokens ?? null,
            ...(u.reasoningTokens !== undefined ? { reasoningTokens: u.reasoningTokens } : {}),
            cost,
            ...(cost != null ? { costSource: reported != null ? 'reported' : 'calculated' } : {}),
            payload,
            payloadTruncated: truncated,
            isError,
        };
        return [{ type: 'step', step }];
    };
    return { push, get warnings() { return warnings; } };
}
// True when a response body is a trace stream (NDJSON), as opposed to a one-shot
// JSON/text reply the HTTP adapters already handle.
export function isNdjson(contentType) {
    return contentType.includes('application/x-ndjson') || contentType.includes('application/jsonl');
}
// Drive the parser over an HTTP response body, yielding chunks as lines complete.
// Synthesizes a terminal `done` if the agent never sent one, matching the local
// script path.
export async function* streamNdjson(body, opts = {}) {
    const streamer = createLineStreamer(createTraceParser(opts));
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let sawDone = false;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            for (const c of streamer.feed(decoder.decode(value, { stream: true }))) {
                if (c.type === 'done')
                    sawDone = true;
                yield c;
            }
        }
        for (const c of streamer.flush()) {
            if (c.type === 'done')
                sawDone = true;
            yield c;
        }
        if (!sawDone)
            yield agentDone();
    }
    finally {
        void reader.cancel().catch(() => { });
        reader.releaseLock();
    }
}
export function createLineStreamer(parser) {
    let buffer = '';
    return {
        feed(text) {
            buffer += text;
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            const out = [];
            for (const line of lines)
                out.push(...parser.push(line.replace(/\r$/, '')));
            return out;
        },
        flush() {
            if (buffer.length === 0)
                return [];
            const rest = buffer.replace(/\r$/, '');
            buffer = '';
            return parser.push(rest);
        },
    };
}
