import { createServer as createHttpServer } from 'node:http'
import { once } from 'node:events'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { createServer } from '../server.js'
import { getDb, closeDb } from '../db/index.js'
import type { Target, AgentTargetConfig, TraceStepRow } from '../types.js'

let server: FastifyInstance
let base: string
let tempDir: string

interface ApiResult { status: number; body: { data?: unknown; error?: string } }
async function req(method: string, path: string, body?: unknown): Promise<ApiResult> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : {} }
}
function data<T>(r: ApiResult): T { return r.body.data as T }

// Send a request with an explicit cross-site Origin, to exercise the CSRF guard.
async function reqOrigin(method: string, path: string, origin: string, body?: unknown): Promise<number> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Origin: origin, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return res.status
}

function script(name: string, body: string): string {
  const p = join(tempDir, name)
  writeFileSync(p, body)
  return p
}

// Emits the full protocol: a think step, a nested tool it already ran, a model
// call with usage+cost, then the answer token and done.
const FULL = `
process.stdin.resume()
const w = o => process.stdout.write(JSON.stringify(o) + '\\n')
w({ type: 'step', id: 'a', kind: 'think', name: 'planning', ms: 10 })
w({ type: 'tool', id: 'b', parent: 'a', name: 'search', ms: 20, args: { q: 'x' }, result: 'ok' })
w({ type: 'model', id: 'c', name: 'gpt-4o', usage: { inputTokens: 5, outputTokens: 7 }, cost: 0.001 })
w({ type: 'token', text: '4' })
w({ type: 'done', usage: { inputTokens: 5, outputTokens: 7 } })
`
// Ran fine but emitted no structured events — degraded, still a valid participant.
const DEGRADED = `process.stdout.write('4')`
// Process death.
const CRASH = `process.stderr.write('boom'); process.exit(1)`
// Only prints the verification marker if the exact injected value reached the process.
const verifySecret = (expected: string) => `process.stdout.write(JSON.stringify({ type: 'token',
  text: process.env.MY_SECRET === ${JSON.stringify(expected)} ? 'injected' : 'mismatch' }) + '\\n')`

function agentBody(command: string, extra: Partial<AgentTargetConfig> & { secrets?: Record<string, string> } = {}) {
  return {
    kind: 'agent',
    name: extra.command ? 'a' : `agent-${Math.random().toString(36).slice(2, 7)}`,
    config: { transport: 'command', command, timeoutMs: 8000, maxSteps: 40, retries: 0, ...extra },
  }
}

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'benchy-agents-'))
  process.env.BENCHY_DIR = tempDir
  server = await createServer(14360, join(tempDir, 'test.db'))
  base = 'http://localhost:14360'
})

afterAll(async () => {
  await server.close()
  closeDb()
  rmSync(tempDir, { recursive: true, force: true })
  delete process.env.BENCHY_DIR
})

beforeEach(() => {
  getDb().prepare('DELETE FROM targets').run()
  getDb().prepare('DELETE FROM results').run()
  getDb().prepare('DELETE FROM runs').run()
  getDb().prepare('DELETE FROM trace_steps').run()
})

describe('agent target CRUD', () => {
  it('creates a command agent with an agent: id and lists it', async () => {
    const created = await req('POST', '/api/targets', agentBody(`node ${script('full.mjs', FULL)}`))
    expect(created.status).toBe(201)
    const t = data<Target>(created)
    expect(t.kind).toBe('agent')
    expect(t.id.startsWith('agent:')).toBe(true)
    const cfg = t.config as AgentTargetConfig
    expect(cfg.transport).toBe('command')
    expect(cfg.maxSteps).toBe(40)

    const list = data<Target[]>(await req('GET', '/api/targets?kind=agent'))
    expect(list).toHaveLength(1)
  })

  it('rejects a command agent with no command and an http agent with no url', async () => {
    expect((await req('POST', '/api/targets', { kind: 'agent', name: 'x', config: { transport: 'command' } })).status).toBe(400)
    expect((await req('POST', '/api/targets', { kind: 'agent', name: 'x', config: { transport: 'http' } })).status).toBe(400)
  })
})

describe('agent secrets are stored by name and never returned', () => {
  it('keeps the value out of every API response, exposing only the ref name', async () => {
    const created = await req('POST', '/api/targets', {
      kind: 'agent', name: 'secret-agent',
      config: { transport: 'command', command: 'node x.mjs', timeoutMs: 8000, maxSteps: 40, retries: 0, secrets: { MY_SECRET: 'topsecret-value' } },
    })
    expect(created.status).toBe(201)
    const t = data<Target>(created)
    const cfg = t.config as AgentTargetConfig
    expect(cfg.secretRefs).toContain('MY_SECRET')
    // The value appears nowhere in the create response…
    expect(JSON.stringify(created.body)).not.toContain('topsecret-value')
    // …nor in a fresh GET / list.
    const got = await req('GET', `/api/targets/${encodeURIComponent(t.id)}`)
    expect(JSON.stringify(got.body)).not.toContain('topsecret-value')
    const listed = await req('GET', '/api/targets?kind=agent')
    expect(JSON.stringify(listed.body)).not.toContain('topsecret-value')
  })

  it('injects the resolved secret into the child env at spawn', async () => {
    const created = await req('POST', '/api/targets', {
      kind: 'agent', name: 'echo-secret',
      config: { transport: 'command', command: `node ${script('echo.mjs', verifySecret('injected-42'))}`, timeoutMs: 8000, maxSteps: 40, retries: 0, secrets: { MY_SECRET: 'injected-42' } },
    })
    const t = data<Target>(created)
    const hs = data<{ output: string }>(await req('POST', `/api/targets/${encodeURIComponent(t.id)}/handshake`, {}))
    expect(hs.output).toBe('injected')
  })
})

describe('handshake distinguishes three outcomes', () => {
  it('full trace: ok + spokeProtocol + step count', async () => {
    const t = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('full2.mjs', FULL)}`)))
    const hs = data<{ ok: boolean; spokeProtocol: boolean; steps: number; output: string }>(
      await req('POST', `/api/targets/${encodeURIComponent(t.id)}/handshake`, {}))
    expect(hs.ok).toBe(true)
    expect(hs.spokeProtocol).toBe(true)
    expect(hs.steps).toBe(3)
    expect(hs.output).toBe('4')
  })

  it('degraded: ran but no structure — ok true, spokeProtocol false', async () => {
    const t = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('deg.mjs', DEGRADED)}`)))
    const hs = data<{ ok: boolean; spokeProtocol: boolean; steps: number }>(
      await req('POST', `/api/targets/${encodeURIComponent(t.id)}/handshake`, {}))
    expect(hs.ok).toBe(true)
    expect(hs.spokeProtocol).toBe(false)
    expect(hs.steps).toBe(0)
  })

  it('crashed: process died — ok false with the error', async () => {
    const t = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('crash.mjs', CRASH)}`)))
    const hs = data<{ ok: boolean; error: string | null }>(
      await req('POST', `/api/targets/${encodeURIComponent(t.id)}/handshake`, {}))
    expect(hs.ok).toBe(false)
    expect(hs.error).toContain('boom')
  })
})

describe('handshake persists health on the agent config for the list dot', () => {
  const health = (t: Target) => (t.config as AgentTargetConfig).lastHandshake

  it('a never-verified agent has no lastHandshake (dot reads unverified)', async () => {
    const t = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('hnv.mjs', FULL)}`)))
    expect(health(t)).toBeUndefined()
  })

  it('full verify persists ok + spokeProtocol + steps + a timestamp, readable via GET', async () => {
    const t = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('hfull.mjs', FULL)}`)))
    await req('POST', `/api/targets/${encodeURIComponent(t.id)}/handshake`, {})
    const h = health(data<Target>(await req('GET', `/api/targets/${encodeURIComponent(t.id)}`)))
    expect(h?.ok).toBe(true)
    expect(h?.spokeProtocol).toBe(true)
    expect(h?.steps).toBe(3)
    expect(typeof h?.at).toBe('number')
  })

  it('a crashed verify persists ok false with the error (row turns red until re-verified)', async () => {
    const t = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('hcrash.mjs', CRASH)}`)))
    await req('POST', `/api/targets/${encodeURIComponent(t.id)}/handshake`, {})
    const h = health(data<Target>(await req('GET', `/api/targets/${encodeURIComponent(t.id)}`)))
    expect(h?.ok).toBe(false)
    expect(h?.error ?? '').toContain('boom')
  })

  it('persisted health carries no secret values — the config stays value-free', async () => {
    const t = data<Target>(await req('POST', '/api/targets', {
      kind: 'agent', name: 'sec',
      config: { transport: 'command', command: `node ${script('hsec.mjs', FULL)}`, timeoutMs: 8000, maxSteps: 40, retries: 0, secrets: { TOK: 'do-not-leak' } },
    }))
    await req('POST', `/api/targets/${encodeURIComponent(t.id)}/handshake`, {})
    const cfg = data<Target>(await req('GET', `/api/targets/${encodeURIComponent(t.id)}`)).config as AgentTargetConfig
    expect(health(data<Target>(await req('GET', `/api/targets/${encodeURIComponent(t.id)}`)))?.ok).toBe(true)
    expect(JSON.stringify(cfg)).not.toContain('do-not-leak')
    expect(cfg.secretRefs).toContain('TOK')
  })
})

describe('a run persists the trace and reads it back in order', () => {
  it('stores each trajectory node and returns them by emission order', async () => {
    const t = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('full3.mjs', FULL)}`)))
    const { runId } = data<{ runId: string }>(await req('POST', '/api/benchmark', { prompts: ['hi'], models: [t.id] }))

    let resultId = ''
    for (let i = 0; i < 200; i++) {
      const run = data<{ status: string; results: { id: string; model: string }[] }>(await req('GET', `/api/runs/${runId}`))
      if (run.status === 'done' || run.status === 'error') { resultId = run.results[0]?.id ?? ''; break }
      await new Promise(r => setTimeout(r, 30))
    }
    expect(resultId).not.toBe('')

    const trace = data<TraceStepRow[]>(await req('GET', `/api/results/${resultId}/trace`))
    expect(trace.map(s => s.kind)).toEqual(['think', 'tool', 'model'])
    // Stored ids are namespaced by result (agents reuse ids across runs), but the
    // parent chain still resolves and depth is derived from it.
    const b = trace[1]
    expect(b.parentId).toBe(trace[0].id)
    expect(b.depth).toBe(1)
    expect(trace[2].cost).toBeCloseTo(0.001, 6)
  })

  it('persists two results whose step ids collide (fixed ids reused across a run)', async () => {
    // The same agent emits the SAME step ids ('a','b','c') for every prompt; two
    // results in one run must not violate the global trace_steps.id PK.
    const t = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('full4.mjs', FULL)}`)))
    const { runId } = data<{ runId: string }>(await req('POST', '/api/benchmark', { prompts: ['one', 'two'], models: [t.id] }))

    let results: { id: string; error: string | null }[] = []
    for (let i = 0; i < 200; i++) {
      const run = data<{ status: string; results: { id: string; error: string | null }[] }>(await req('GET', `/api/runs/${runId}`))
      if (run.status === 'done' || run.status === 'error') { results = run.results; break }
      await new Promise(r => setTimeout(r, 30))
    }
    expect(results).toHaveLength(2)
    for (const r of results) {
      expect(r.error).toBeNull()
      const trace = data<TraceStepRow[]>(await req('GET', `/api/results/${r.id}/trace`))
      expect(trace.map(s => s.kind)).toEqual(['think', 'tool', 'model'])
    }
  })
})

describe('agent endpoints refuse cross-site and handle bad targets', () => {
  it('handshake is refused from a cross-site origin (executes a user command — must be local)', async () => {
    const t = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('full5.mjs', FULL)}`)))
    // A page on another origin must never trigger command execution.
    expect(await reqOrigin('POST', `/api/targets/${encodeURIComponent(t.id)}/handshake`, 'http://evil.example', {})).toBe(403)
    // A localhost origin (how the real UI calls it) is allowed.
    expect(await reqOrigin('POST', `/api/targets/${encodeURIComponent(t.id)}/handshake`, 'http://localhost:5173', {})).toBe(200)
  })

  it('handshake rejects a model target and a missing target', async () => {
    const m = data<Target>(await req('POST', '/api/targets', { kind: 'model', name: 'm', config: { providerId: 'openai', model: 'gpt-4o' } }))
    expect((await req('POST', `/api/targets/${encodeURIComponent(m.id)}/handshake`, {})).status).toBe(400)
    expect((await req('POST', '/api/targets/agent:ghost/handshake', {})).status).toBe(404)
  })

  it('trace of an unknown or non-agent result is an empty array, not a 500', async () => {
    const res = await req('GET', '/api/results/does-not-exist/trace')
    expect(res.status).toBe(200)
    expect(data<TraceStepRow[]>(res)).toEqual([])
  })

  it('a saved agent keeps its secret across an edit that does not resend the value', async () => {
    const created = data<Target>(await req('POST', '/api/targets', {
      kind: 'agent', name: 'keep-secret',
      config: { transport: 'command', command: `node ${script('echo2.mjs', verifySecret('persist-me'))}`, timeoutMs: 8000, maxSteps: 40, retries: 0, secrets: { MY_SECRET: 'persist-me' } },
    }))
    // First run injects the secret.
    expect(data<{ output: string }>(await req('POST', `/api/targets/${encodeURIComponent(created.id)}/handshake`, {})).output).toBe('injected')
    // An edit that keeps the ref but sends NO new value must not wipe the stored one.
    await req('PATCH', `/api/targets/${encodeURIComponent(created.id)}`, {
      config: { transport: 'command', command: `node ${script('echo2.mjs', verifySecret('persist-me'))}`, timeoutMs: 9000, maxSteps: 40, retries: 0, secretRefs: ['MY_SECRET'] },
    })
    expect(data<{ output: string }>(await req('POST', `/api/targets/${encodeURIComponent(created.id)}/handshake`, {})).output).toBe('injected')
  })
})

async function runAgent(id: string): Promise<import('../types.js').Result> {
  const started = await req('POST', '/api/benchmark', { prompts: ['test'], models: [id] })
  expect(started.status).toBe(202)
  const { runId } = data<{ runId: string }>(started)
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    const run = data<{ status: string; results: import('../types.js').Result[] }>(await req('GET', `/api/runs/${runId}`))
    if (run.status === 'done' || run.status === 'error') return run.results[0]
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error('Agent benchmark did not complete')
}

describe('Stage 5 execution accounting', () => {
  it('uses final usage field by field and prices the real models without charging parent summaries', async () => {
    const program = `
      const emit = event => console.log(JSON.stringify(event))
      emit({ type: 'step', id: 'group', cost: 99 })
      emit({ type: 'model', id: 'a', parent: 'group', name: 'gpt-4o',
        usage: { inputTokens: 10, outputTokens: 0 } })
      emit({ type: 'model', id: 'b', parent: 'group', model: 'gpt-4o-mini', name: 'routing',
        usage: { inputTokens: 20, outputTokens: 0 } })
      emit({ type: 'model', name: 'unpriced-model', usage: { inputTokens: 7, outputTokens: 0 } })
      emit({ type: 'done', usage: { inputTokens: 38, reasoningTokens: 0 } })
    `
    const t = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('ledger.mjs', program)}`)))
    const hs = data<import('../agentRun.js').HandshakeResult>(await req('POST', `/api/targets/${t.id}/handshake`, {}))
    const result = await runAgent(t.id)
    expect(hs.reportedUsage).toEqual({ inputTokens: 38, outputTokens: 0, reasoningTokens: 0 })
    expect(result.metrics).toMatchObject(hs.reportedUsage)
    expect(result.execution?.cost.usd).toBeCloseTo((10 * 2.5 + 20 * 0.15) / 1e6, 12)
    expect(result.execution?.cost).toMatchObject({ complete: false, sources: ['calculated'] })
    expect(result.execution).toMatchObject({ status: 'completed', evaluationStatus: 'unscored' })
  })

  it('accumulates failed attempts and leaves retries disabled without an idempotency assertion', async () => {
    const marker = join(tempDir, 'retry-marker')
    const program = `
      import { existsSync, writeFileSync } from 'node:fs'
      const marker = ${JSON.stringify(marker)}
      const retry = existsSync(marker)
      console.log(JSON.stringify({ type: 'model', id: 'model', name: 'gpt-4o',
        cost: retry ? 0.002 : 0.001, usage: { inputTokens: retry ? 3 : 2, outputTokens: 0 } }))
      if (!retry) {
        writeFileSync(marker, '')
        process.exitCode = 1
      } else {
        console.log(JSON.stringify({ type: 'token', text: 'recovered' }))
      }
    `
    const command = `node ${script('retry.mjs', program)}`
    const unsafe = data<Target>(await req('POST', '/api/targets', agentBody(command, { retries: 1 })))
    const single = await runAgent(unsafe.id)
    expect(single.execution).toMatchObject({ status: 'crashed', retryCount: 0 })
    rmSync(marker)
    const safe = data<Target>(await req('POST', '/api/targets', agentBody(command, { retries: 1, retryIdempotent: true })))
    const result = await runAgent(safe.id)
    expect(result.text).toBe('recovered')
    expect(result.metrics.inputTokens).toBe(5)
    expect(result.metrics.outputTokens).toBe(0)
    expect(result.execution).toMatchObject({ status: 'completed', retryCount: 1,
      cost: { usd: 0.003, complete: true, sources: ['reported'] } })
    const attempts = result.execution!.attempts
    expect(attempts.map(attempt => attempt.status)).toEqual(['crashed', 'completed'])
    expect(result.metrics.totalTime).toBeGreaterThanOrEqual(attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0))
    const trace = data<TraceStepRow[]>(await req('GET', `/api/results/${result.id}/trace`))
    expect(trace.map(step => step.id)).toEqual(attempts.map(attempt => `${result.id}:${attempt.id}:model`))
  })

  it('distinguishes no telemetry from zero and redacts split secret tokens', async () => {
    const program = `
      const key = process.env.KEY
      for (const text of [key.slice(0, 3), key.slice(3)]) console.log(JSON.stringify({ type: 'token', text }))
    `
    const target = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('redact.mjs', program)}`, {
      secrets: { KEY: 'private-test-marker' },
    })))
    const result = await runAgent(target.id)
    expect(result.text).toBe('[redacted]')
    expect(result.metrics).toMatchObject({ inputTokens: null, outputTokens: null })
    expect(result.execution?.cost).toEqual({ usd: null, complete: false, sources: [] })
  })

  it.each([
    [{ maxSteps: 0 }, 'step_limit_exceeded'],
    [{ maxCostUsd: 0 }, 'budget_exceeded'],
    [{ maxTokens: 0 }, 'budget_exceeded'],
    [{ maxOutputBytes: 16 }, 'infrastructure_error'],
  ] as const)('enforces %j and records %s', async (limits, status) => {
    const target = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('limits.mjs', FULL)}`, limits)))
    const result = await runAgent(target.id)
    expect(result.execution).toMatchObject({ status, evaluationStatus: 'unscored' })
    expect(result.error).toBeTruthy()
  })

  it('counts linked tool failures once and unlinked scope-tool errors as failed calls', async () => {
    const program = `
      const emit = event => console.log(JSON.stringify(event))
      emit({ type: 'tool', id: 'failed', name: 'search', isError: true })
      emit({ type: 'error', parent: 'failed', scope: 'tool', name: 'first failure' })
      emit({ type: 'error', scope: 'tool', name: 'second failure' })
      emit({ type: 'tool', name: 'search retry' })
      emit({ type: 'token', text: 'recovered' })
    `
    const t = data<Target>(await req('POST', '/api/targets', agentBody(`node ${script('tool-errors.mjs', program)}`)))
    const result = await runAgent(t.id)
    const { traceAggregate } = await import('../traceStore.js')
    expect(traceAggregate(result.id)).toMatchObject({ toolCalls: 3, toolErrors: 2 })
    expect(result.execution?.status).toBe('completed')
    expect(result.text).toBe('recovered')
  })
})

describe('remote agent transport limits', () => {
  it.each(['headers', 'body'] as const)('times out a remote agent stalled on %s and sends configured authentication', async phase => {
    let authorization: string | string[] | undefined
    const remote = createHttpServer((request, response) => {
      authorization = request.headers['x-benchy-test']
      request.resume()
      if (phase === 'body') {
        response.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        response.write('{"type":"step","name":"started"}\n')
      }
    })
    remote.listen(0, '127.0.0.1')
    await once(remote, 'listening')
    const address = remote.address()
    if (!address || typeof address === 'string') throw new Error('Remote HTTP fixture has no address')
    try {
      const t = data<Target>(await req('POST', '/api/targets', {
        kind: 'agent', name: `remote-stall-${phase}`,
        config: { transport: 'http', url: `http://127.0.0.1:${address.port}/agent`,
          timeoutMs: 200, authHeader: 'X-Benchy-Test', secrets: { TEST_HTTP_KEY: 'test-secret' } },
      }))
      const result = await runAgent(t.id)
      expect(authorization).toBe('test-secret')
      expect(result.execution).toMatchObject({ status: 'timeout', evaluationStatus: 'unscored' })
      expect(JSON.stringify(result)).not.toContain('test-secret')
      expect(result.error).toContain('timed out')
    } finally {
      remote.close()
      remote.closeAllConnections()
    }
  })

  it('handles webhook NDJSON and reports disconnect-only cancellation', async () => {
    let authorization: string | string[] | undefined
    const remote = createHttpServer((request, response) => {
      authorization = request.headers['x-webhook-secret']
      request.resume()
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      response.end([
        '{"type":"model","name":"gpt-4o","usage":{"inputTokens":7,"outputTokens":0}}',
        '{"type":"done","usage":{"inputTokens":7,"outputTokens":0},"cancellation":"unsupported"}',
      ].join('\n'))
    })
    remote.listen(0, '127.0.0.1')
    await once(remote, 'listening')
    const address = remote.address()
    if (!address || typeof address === 'string') throw new Error('Remote HTTP fixture has no address')
    try {
      const t = data<Target>(await req('POST', '/api/targets', {
        kind: 'agent', name: 'explicit-webhook',
        config: { transport: 'webhook', url: `http://127.0.0.1:${address.port}/invoke`,
          secrets: { TEST_WEBHOOK_KEY: 'webhook-test-secret' } },
      }))
      const hs = data<import('../agentRun.js').HandshakeResult>(await req('POST', `/api/targets/${t.id}/handshake`, {}))
      expect(authorization).toBe('webhook-test-secret')
      expect(hs).toMatchObject({ cancellation: 'disconnect-only', remoteCancellation: 'unsupported', executionStatus: 'completed',
        reportedUsage: { inputTokens: 7, outputTokens: 0 }, cost: { complete: true, sources: ['calculated'] } })
    } finally {
      remote.close()
      remote.closeAllConnections()
    }
  })
})

it('bounds concurrent remote executions across independent runs', async () => {
  let active = 0
  let peak = 0
  const remote = createHttpServer((request, response) => {
    request.resume()
    active++
    peak = Math.max(peak, active)
    setTimeout(() => {
      active--
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end('{"text":"ok"}')
    }, 100)
  })
  remote.listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const address = remote.address()
  if (!address || typeof address === 'string') throw new Error('Remote HTTP fixture has no address')
  try {
    const t = data<Target>(await req('POST', '/api/targets', {
      kind: 'agent', name: 'concurrency fixture',
      config: { transport: 'http', url: `http://127.0.0.1:${address.port}/agent` },
    }))
    const results = await Promise.all(Array.from({ length: 7 }, () => runAgent(t.id)))
    expect(results.map(result => result.text)).toEqual(Array(7).fill('ok'))
    expect(peak).toBe(4)
  } finally {
    remote.close()
    remote.closeAllConnections()
  }
})
