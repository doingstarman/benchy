import { getDb } from './db/index.js'
import type { CostSource, TraceErrorScope, TraceStep } from './adapters/base.js'
import type { TraceStepRow } from './types.js'

// Persist a result's full trajectory. Called once with the ordered steps captured
// live from the trace stream, mirroring how tool_calls is written on the result.
//
// A step's `id` is unique only WITHIN a run — agents legitimately reuse the same
// ids across runs (a fixed script prints "plan"/"calc" every time). trace_steps.id
// is a global PK, so we namespace the stored id (and parent ref) by result_id to
// keep them globally unique while the parent chain still resolves per result.
export function insertTraceSteps(resultId: string, steps: TraceStep[]): void {
  if (steps.length === 0) return
  const db = getDb()
  const now = Date.now()
  const gid = (id: string) => `${resultId}:${id}`
  const stmt = db.prepare(
    `INSERT INTO trace_steps
      (id, result_id, step_index, parent_id, kind, name, ms, input_tokens, output_tokens, cost, payload, payload_truncated, is_error, created_at, cost_source, error_scope)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  db.transaction(() => {
    steps.forEach((s, i) => {
      stmt.run(
        gid(s.id), resultId, i, s.parentId != null ? gid(s.parentId) : null,
        s.kind, s.name, s.ms,
        s.inputTokens, s.outputTokens, s.cost, s.payload,
        s.payloadTruncated ? 1 : 0, s.isError ? 1 : 0, now, s.costSource ?? null, s.errorScope ?? null,
      )
    })
  })()
}

interface Row {
  id: string; parent_id: string | null; kind: string; name: string | null; ms: number | null
  input_tokens: number | null; output_tokens: number | null; cost: number | null
  payload: string | null; payload_truncated: number; is_error: number
  cost_source: CostSource | null; error_scope: TraceErrorScope | null
}

// Read a result's trajectory back in emission order, deriving each node's render
// depth from the parent chain (parents always precede children, so a single pass
// suffices).
export function readTrace(resultId: string): TraceStepRow[] {
  const rows = getDb().prepare(
    `SELECT id, parent_id, kind, name, ms, input_tokens, output_tokens, cost, payload, payload_truncated, is_error, cost_source, error_scope
       FROM trace_steps WHERE result_id = ? ORDER BY step_index`,
  ).all(resultId) as Row[]

  const depthById = new Map<string, number>()
  return rows.map(r => {
    const depth = r.parent_id != null && depthById.has(r.parent_id) ? (depthById.get(r.parent_id) as number) + 1 : 0
    depthById.set(r.id, depth)
    return {
      id: r.id,
      parentId: r.parent_id,
      depth,
      kind: r.kind,
      name: r.name,
      ms: r.ms,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cost: r.cost,
      ...(r.cost_source ? { costSource: r.cost_source } : {}),
      ...(r.error_scope ? { errorScope: r.error_scope } : {}),
      payload: r.payload,
      payloadTruncated: r.payload_truncated === 1,
      isError: r.is_error === 1,
    }
  })
}

// The per-result aggregates the agent built-in metrics resolve over. Cheap enough
// to compute from the stored steps on read.
export interface TraceAggregate {
  steps: number
  toolCalls: number
  toolErrors: number
  agentCost: number | null
}

export function traceAggregate(resultId: string): TraceAggregate | null {
  const db = getDb()
  const rows = db.prepare(
    'SELECT id, parent_id, kind, cost, is_error, error_scope FROM trace_steps WHERE result_id = ?',
  ).all(resultId) as Pick<Row, 'id' | 'parent_id' | 'kind' | 'cost' | 'is_error' | 'error_scope'>[]
  const saved = db.prepare('SELECT execution FROM results WHERE id = ?').get(resultId) as { execution: string | null } | undefined
  if (rows.length === 0 && !saved?.execution) return null
  const tools = new Map(rows.filter(row => row.kind === 'tool').map(row => [row.id, row.is_error === 1]))
  for (const row of rows) {
    if (row.error_scope !== 'tool') continue
    tools.set(row.parent_id && tools.has(row.parent_id) ? row.parent_id : row.id, true)
  }
  const legacyCosts = rows.flatMap(row => row.cost == null ? [] : [row.cost])
  const agentCost = saved?.execution
    ? (JSON.parse(saved.execution) as import('./agentRun.js').ExecutionRecord).cost.usd
    : legacyCosts.length ? legacyCosts.reduce((total, value) => total + value, 0) : null
  return { steps: rows.length, toolCalls: tools.size, toolErrors: [...tools.values()].filter(Boolean).length, agentCost }
}
