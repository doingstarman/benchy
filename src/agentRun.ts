import { randomUUID } from 'node:crypto'
import type { Adapter, AdapterConfig, AgentAdapterOptions, Chunk, ExecutionStatus, Message, TraceStep } from './adapters/base.js'
import { scriptAdapter } from './adapters/script.js'
import { httpJsonAdapter } from './adapters/http-json.js'
import { webhookAdapter } from './adapters/webhook.js'
import { aggregateAgentTelemetry, sumKnown, type AgentCost, type AgentUsage } from './agentTelemetry.js'
import { resolveSecrets } from './config.js'
import type { AgentTargetConfig } from './types.js'

// Turns an agent target's config into an adapter + AdapterConfig, resolving named
// secrets into the child's env (command) or the auth header (http) at the last
// moment. Secrets never touch the target row — they are read here and handed
// straight to the transport.
async function buildAgentCall(
  cfg: AgentTargetConfig,
  model: string,
): Promise<{ adapter: Adapter; config: AdapterConfig; secretValues: string[] }> {
  const secrets = await resolveSecrets(cfg.secretRefs ?? [])
  const secretValues = Object.values(secrets).filter(Boolean).sort((a, b) => b.length - a.length)
  const agent: AgentAdapterOptions = {
    cwd: cfg.cwd,
    maxOutputBytes: cfg.maxOutputBytes ?? 4 * 1024 * 1024,
    authHeader: cfg.authHeader,
  }
  if (cfg.transport === 'command') {
    agent.env = { ...(cfg.env ?? {}), ...secrets }
    return { adapter: scriptAdapter, secretValues, config: { model, baseUrl: cfg.command, agent } }
  }
  // http: the first secret ref (if any) is the auth token.
  const firstRef = cfg.secretRefs?.[0]
  const apiKey = firstRef ? secrets[firstRef] : undefined
  const adapter = (cfg.transport === 'webhook' || cfg.url?.includes('/webhook')) ? webhookAdapter : httpJsonAdapter
  return { adapter, secretValues, config: { model, baseUrl: cfg.url, apiKey, agent } }
}

// What one agent run produced, in a shape both the handshake and the benchmark
// cell consume.
export interface AgentRunOutcome {
  steps: TraceStep[]
  text: string
  reasoning: string
  usage: AgentUsage
  cost: AgentCost
  status: ExecutionStatus
  remoteCancellation: 'supported' | 'unsupported' | 'unknown'
  ttfs: number | null
  // Set to the fatal error's message; scope tells process-death from declared
  // task failure. null when the run completed.
  error: string | null
  errorScope: 'agent' | 'task' | null
}

// Drive an agent stream to completion, folding its chunks into an outcome. Pure
// consumption — no persistence — so the handshake and the run path share it.
const MAX_ACTIVE_AGENTS = 4
let active = 0
const waiting = new Set<() => void>()

export async function acquireExecutionSlot(signal: AbortSignal): Promise<() => void> {
  while (active >= MAX_ACTIVE_AGENTS && !signal.aborted) {
    await new Promise<void>(resolve => {
      const wake = () => {
        waiting.delete(wake)
        signal.removeEventListener('abort', wake)
        resolve()
      }
      waiting.add(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }
  signal.throwIfAborted()
  active++
  return () => {
    active--
    waiting.values().next().value?.()
  }
}

function redact(value: string, secrets: string[]): string {
  for (const secret of secrets) value = value.replaceAll(secret, '[redacted]')
  return value
}

// Keep a possible secret prefix until the next chunk so split tokens are safe.
function streamingRedactor(secrets: string[]) {
  let pending = ''
  const longest = secrets[0]?.length ?? 0
  return (value: string, flush = false): string => {
    if (!longest) return value
    value = pending + value
    pending = ''
    let output = ''
    let offset = 0
    while (offset < value.length) {
      let first = value.length
      let length = 0
      for (const secret of secrets) {
        const index = value.indexOf(secret, offset)
        if (index >= 0 && index < first) { first = index; length = secret.length }
      }
      if (!length) break
      output += value.slice(offset, first) + '[redacted]'
      offset = first + length
    }
    const rest = value.slice(offset)
    if (!flush) {
      for (let size = Math.min(longest - 1, rest.length); size > 0; size--) {
        const suffix = rest.slice(-size)
        if (secrets.some(secret => secret.startsWith(suffix))) { pending = suffix; break }
      }
    }
    return output + rest.slice(0, rest.length - pending.length)
  }
}

export async function executeAgent(
  cfg: AgentTargetConfig,
  model: string,
  messages: Message[],
  parent?: AbortSignal,
  onChunk?: (chunk: Chunk) => void,
  onStarted?: () => void,
): Promise<AgentRunOutcome> {
  const started = Date.now()
  const controller = new AbortController()
  const timeoutMs = cfg.timeoutMs > 0 ? Math.min(cfg.timeoutMs, 2_147_483_647) : 120_000
  const deadline = AbortSignal.timeout(timeoutMs)
  const signal = AbortSignal.any(parent ? [controller.signal, deadline, parent] : [controller.signal, deadline])
  const steps: TraceStep[] = []
  let text = '', reasoning = ''
  let ttfs: number | null = null
  let terminal: Extract<Chunk, { type: 'done' }> | undefined
  let error: string | null = null
  let errorScope: AgentRunOutcome['errorScope'] = null
  let status: ExecutionStatus = 'completed'
  let release: (() => void) | undefined
  let outputBytes = 0

  try {
    release = await acquireExecutionSlot(signal)
    onStarted?.()
    const { adapter, config, secretValues } = await buildAgentCall(cfg, model)
    const redactToken = streamingRedactor(secretValues)
    const redactReasoning = streamingRedactor(secretValues)
    signal.throwIfAborted()
    const safeIds = new Map<string, string>()
    for await (const raw of adapter.stream(messages, { ...config, signal })) {
      let chunk = raw
      if (secretValues.length) {
        if (raw.type === 'token') chunk = { ...raw, text: redactToken(raw.text) }
        else if (raw.type === 'reasoning') chunk = { ...raw, text: redactReasoning(raw.text) }
        else if (raw.type === 'error') chunk = { ...raw, message: redact(raw.message, secretValues) }
        else if (raw.type === 'step') {
          const step = raw.step
          const payloadSecrets = secretValues.map(secret => JSON.stringify(secret).slice(1, -1))
          // IDs are correlated without publishing agent-supplied values that include secrets.
          const redactId = (id: string) => {
            if (!secretValues.some(secret => id.includes(secret))) return id
            const alias = safeIds.get(id) ?? randomUUID()
            safeIds.set(id, alias)
            return alias
          }
          chunk = { ...raw, step: { ...step,
            id: redactId(step.id), parentId: step.parentId == null ? null : redactId(step.parentId),
            name: step.name == null ? null : redact(step.name, secretValues),
            payload: step.payload == null ? null : redact(step.payload, payloadSecrets),
          } }
        }
      }
      if (signal.aborted) break
      switch (chunk.type) {
        case 'token':
          if (ttfs === null && chunk.text) ttfs = Date.now() - started
          text += chunk.text
          outputBytes += raw.type === 'token' || raw.type === 'reasoning' ? Buffer.byteLength(raw.text) : 0
          break
        case 'reasoning':
          reasoning += chunk.text
          outputBytes += raw.type === 'token' || raw.type === 'reasoning' ? Buffer.byteLength(raw.text) : 0
          break
        case 'step':
          steps.push(chunk.step)
          break
        case 'done':
          terminal = chunk
          break
        case 'error':
          error = chunk.message
          errorScope = chunk.scope === 'task' ? 'task' : 'agent'
          status = chunk.status ?? (errorScope === 'task' ? 'completed' :
            chunk.scope === 'agent' || cfg.transport === 'command' ? 'crashed' : 'infrastructure_error')
          break
      }
      if (chunk.type === 'step' || chunk.type === 'done') {
        const { usage, cost } = aggregateAgentTelemetry(steps, terminal)
        if (steps.length > cfg.maxSteps) {
          status = 'step_limit_exceeded'
          error = `step limit reached (${cfg.maxSteps})`
        } else if (cfg.maxCostUsd != null && cost.usd != null && cost.usd > cfg.maxCostUsd) {
          status = 'budget_exceeded'
          error = `cost limit reached ($${cfg.maxCostUsd})`
        } else if (cfg.maxTokens != null && (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) > cfg.maxTokens) {
          status = 'budget_exceeded'
          error = `token limit reached (${cfg.maxTokens})`
        }
      }
      if (outputBytes > (config.agent?.maxOutputBytes ?? Infinity)) {
        status = 'infrastructure_error'
        error = 'agent output limit reached'
      }
      if ((chunk.type !== 'token' && chunk.type !== 'reasoning') || chunk.text) onChunk?.(chunk)
      if (error) {
        controller.abort()
        break
      }
    }
    if (!signal.aborted) {
      const tail = redactToken('', true)
      const reasoningTail = redactReasoning('', true)
      if (tail) { text += tail; onChunk?.({ type: 'token', text: tail }) }
      if (reasoningTail) { reasoning += reasoningTail; onChunk?.({ type: 'reasoning', text: reasoningTail }) }
    }
  } catch {
    if (!signal.aborted) {
      status = 'infrastructure_error'
      error = 'agent transport failed'
      errorScope = 'agent'
    }
  } finally {
    release?.()
  }
  if (parent?.aborted) {
    status = 'cancelled'
    error = null
  } else if (deadline.aborted && !controller.signal.aborted) {
    status = 'timeout'
    error = `agent timed out after ${timeoutMs}ms`
  }
  return { steps, text, reasoning, ttfs, error, errorScope, status,
    remoteCancellation: terminal?.cancellation ?? 'unknown', ...aggregateAgentTelemetry(steps, terminal) }
}

export interface ExecutionAttempt {
  id: string
  durationMs: number
  errorScope: AgentRunOutcome['errorScope']
  error: string | null
  agentRetryCount: number
  trajectory?: TraceStep[]
  status: ExecutionStatus
  usage: AgentUsage
  cost: AgentCost
}

export function emptyExecution(status: ExecutionStatus): ExecutionRecord {
  return { status, evaluationStatus: 'unscored', cost: { usd: null, complete: false, sources: [] }, attempts: [], retryCount: 0 }
}

export interface ExecutionRecord {
  status: ExecutionStatus
  evaluationStatus: import('./adapters/base.js').EvaluationStatus
  cost: AgentCost
  attempts: ExecutionAttempt[]
  retryCount: number
}

interface AttemptOptions {
  signal?: AbortSignal
  onChunk?: (chunk: Chunk, attemptId: string) => void
  onStarted?: () => void
  embedTrajectory?: boolean
}

export async function executeAgentAttempts(
  cfg: AgentTargetConfig,
  model: string,
  messages: Message[],
  { signal, onChunk, onStarted, embedTrajectory }: AttemptOptions = {},
) {
  const attempts: ExecutionAttempt[] = []
  const steps: TraceStep[] = []
  const started = Date.now()
  const retries = cfg.retryIdempotent ? Math.min(20, Math.max(0, Math.floor(cfg.retries))) : 0
  const spending: AgentCost[] = []
  const timeLimit = cfg.timeoutMs > 0 ? cfg.timeoutMs : 120_000
  let outcome: AgentRunOutcome
  do {
    const id = randomUUID()
    const begin = Date.now()
    const identify = (step: TraceStep): TraceStep => ({
      ...step, id: `${id}:${step.id}`,
      parentId: step.parentId == null ? null : `${id}:${step.parentId}`,
    })
    const spent = sumKnown(spending.map(cost => cost.usd)) ?? 0
    const used = attempts.reduce((total, attempt) =>
      total + (attempt.usage.inputTokens ?? 0) + (attempt.usage.outputTokens ?? 0), 0)
    outcome = await executeAgent({
      ...cfg,
      timeoutMs: Math.max(1, timeLimit - (Date.now() - started)),
      maxCostUsd: cfg.maxCostUsd == null ? undefined : Math.max(0, cfg.maxCostUsd - spent),
      maxTokens: cfg.maxTokens == null ? undefined : Math.max(0, cfg.maxTokens - used),
    }, model, messages, signal, chunk => {
      onChunk?.(chunk.type === 'step' ? { type: 'step', step: identify(chunk.step) } : chunk, id)
    }, attempts.length === 0 ? onStarted : undefined)
    const trajectory = outcome.steps.map(identify)
    attempts.push({ id, durationMs: Date.now() - begin, status: outcome.status,
      errorScope: outcome.errorScope, error: outcome.error, usage: outcome.usage, cost: outcome.cost,
      agentRetryCount: outcome.steps.filter(step => step.kind === 'retry').length,
      ...(embedTrajectory ? { trajectory } : {}),
    })
    spending.push(outcome.cost)
    steps.push(...trajectory)
  } while (outcome.status === 'crashed' && attempts.length <= retries && !signal?.aborted && Date.now() - started < timeLimit)

  const usage: AgentUsage = {
    inputTokens: sumKnown(attempts.map(attempt => attempt.usage.inputTokens)),
    outputTokens: sumKnown(attempts.map(attempt => attempt.usage.outputTokens)),
    reasoningTokens: sumKnown(attempts.map(attempt => attempt.usage.reasoningTokens)),
  }
  const execution: ExecutionRecord = {
    status: outcome.status,
    evaluationStatus: 'unscored',
    cost: {
      usd: sumKnown(spending.map(cost => cost.usd)),
      complete: spending.every(cost => cost.complete),
      sources: [...new Set(spending.flatMap(cost => cost.sources))],
    },
    attempts,
    retryCount: attempts.length - 1,
  }
  return { ...outcome, steps, usage, execution, totalTime: Date.now() - started }
}

// A once-off diagnostic run on a trivial prompt. Reports on TWO axes: did the
// process work (ran, exit, wall) and did it speak the protocol (how many step
// events). That is why there are three outcomes, not two: full trace / ran but no
// structure (degraded) / process died.
export interface HandshakeResult {
  ok: boolean
  spokeProtocol: boolean
  steps: number
  reportedUsage: AgentUsage
  cost?: AgentCost
  executionStatus?: ExecutionStatus
  cancellation?: 'process-tree' | 'disconnect-only'
  remoteCancellation?: AgentRunOutcome['remoteCancellation']
  output: string
  error: string | null
}

const DEFAULT_HANDSHAKE_PROMPT = 'What is 2+2? Answer with a single number.'

export async function handshakeAgent(cfg: AgentTargetConfig, model: string, prompt?: string): Promise<HandshakeResult> {
  const messages: Message[] = [{ role: 'user', content: prompt?.trim() || DEFAULT_HANDSHAKE_PROMPT }]
  const outcome = await executeAgent(cfg, model, messages)
  return {
    ok: outcome.error === null,
    spokeProtocol: outcome.steps.length > 0,
    steps: outcome.steps.length,
    reportedUsage: outcome.usage,
    cost: outcome.cost,
    executionStatus: outcome.status,
    cancellation: cfg.transport === 'command' ? 'process-tree' : 'disconnect-only',
    ...(cfg.transport !== 'command' ? { remoteCancellation: outcome.remoteCancellation } : {}),
    output: outcome.text.trim(),
    error: outcome.error,
  }
}
