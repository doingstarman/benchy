import type { Chunk, CostSource, TraceStep } from './adapters/base.js'

export interface AgentUsage {
  inputTokens: number | null
  outputTokens: number | null
  reasoningTokens: number | null
}

export interface AgentCost {
  usd: number | null
  complete: boolean
  sources: CostSource[]
}

export function sumKnown(values: (number | null | undefined)[]): number | null {
  let total: number | null = null
  for (const value of values) {
    if (value != null) total = (total ?? 0) + value
  }
  return total
}

export function aggregateAgentTelemetry(steps: TraceStep[], done?: Extract<Chunk, { type: 'done' }>) {
  // A parent's roll-up is superseded by descendants that report underlying work.
  const parents = new Map(steps.map(step => [step.id, step.parentId]))
  const summaries = new Set<string>()
  for (const step of steps) {
    if (step.kind !== 'model' && step.cost == null) continue
    for (let parent = step.parentId; parent != null; parent = parents.get(parent) ?? null) {
      summaries.add(parent)
    }
  }
  const leaves = steps.filter(step => !summaries.has(step.id))
  const models = leaves.filter(step => step.kind === 'model')
  const charges = leaves.filter(step => step.kind === 'model' || step.cost != null)
  const usage: AgentUsage = {
    inputTokens: sumKnown(models.map(step => step.inputTokens)),
    outputTokens: sumKnown(models.map(step => step.outputTokens)),
    reasoningTokens: sumKnown(models.map(step => step.reasoningTokens)),
  }
  for (const key of ['inputTokens', 'outputTokens', 'reasoningTokens'] as const) {
    const final = done?.usage[key]
    if (final !== undefined && !done?.missingUsage?.includes(key)) usage[key] = final
  }

  const modelTotalsMatch = (['inputTokens', 'outputTokens'] as const).every(key => {
    return usage[key] === sumKnown(models.map(step => step[key]))
  })
  const cost: AgentCost = {
    usd: sumKnown(charges.map(step => step.cost)),
    complete: models.length > 0 && charges.every(step => step.cost != null) && modelTotalsMatch,
    sources: [...new Set(charges.flatMap(step => step.costSource ?? []))],
  }
  return { usage, cost }
}
