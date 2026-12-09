import type { ModelPricing } from './pricing.js'

export type ProviderType =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'openai-compatible'
  | 'local'
  | 'custom'
  | 'http-json'
  | 'script'
  | 'webhook'

export interface ProviderDefaults {
  temperature?: number | null
  topP?: number | null
  topK?: number | null
  maxOutputTokens?: number | null
  contextBudget?: number | null
  truncation?: 'auto' | 'start' | 'middle' | 'end' | null
  timeoutMs?: number | null
  retries?: number | null
  streaming?: boolean | null
  // Anthropic and Google only think when asked to, and asking changes the
  // measurement (slower, more tokens). Off by default so an ordinary run stays
  // byte-for-byte what it was. OpenAI-compatible providers ignore this: their
  // reasoning already rides along in the stream for free.
  extendedThinking?: boolean | null
}

export type RunSettingsOverrides = Partial<ProviderDefaults>

export interface RunSettings {
  global?: RunSettingsOverrides
  perModel?: Record<string, RunSettingsOverrides>
}

export interface Provider {
  id: string
  name: string
  type: ProviderType
  apiKey?: string
  baseUrl?: string
  models: string[]
  enabled: boolean
  timeout?: number
  retries?: number
  defaults?: ProviderDefaults
  // Per-model USD price overrides (model name → per-1M prices), preferred over the
  // curated DEFAULT_PRICING table. Not a secret, so it rides along in ProviderView.
  pricing?: Record<string, ModelPricing>
}

// A target: a benchmark participant. 'model' is the only kind this stage ships;
// 'agent'/'pipeline' are future kinds with their own config shapes.
export type TargetKind = 'model' | 'agent' | 'pipeline'

// config for kind='model'. defaults/pricing override the provider connection's own.
export interface ModelTargetConfig {
  providerId: string
  model: string
  defaults?: ProviderDefaults
  pricing?: ModelPricing
}

// config for kind='agent': a user program benchy runs and reads a trace from.
// SECURITY: secrets are NEVER stored here — the target keeps only `secretRefs`
// (names), resolved from ~/.benchy/config.json into the child's env at spawn.
// `env` holds only non-secret name→value pairs. See docs/agent-protocol.md.
// The last verify (handshake) outcome, persisted on the agent config so the list
// shows a health dot without re-running. `ok=false` = the process died (red);
// otherwise green — full trace, or degraded (ran but spoke no protocol). Value-free,
// so it rides out to clients with the rest of the stored agent config.
export interface AgentHealth {
  ok: boolean
  spokeProtocol: boolean
  steps: number
  error: string | null
  at: number
}

export interface AgentTargetConfig {
  transport: 'command' | 'http' | 'webhook'
  command?: string                        // transport='command'
  cwd?: string
  url?: string                            // transport='http'
  authHeader?: string                     // transport='http', e.g. 'Authorization'
  env?: Record<string, string>
  secretRefs?: string[]                   // names of secrets in config.json
  timeoutMs: number
  maxSteps: number
  maxCostUsd?: number
  maxTokens?: number
  maxOutputBytes?: number
  retries: number
  retryIdempotent?: boolean
  lastHandshake?: AgentHealth             // written by the handshake route; never user-set
}

// config for kind='pipeline': a participant that is itself a graph of participants.
// `mode` chooses who runs the stages — benchy ('internal', a DAG it topo-runs) or an
// external program it only observes via the trace protocol ('external', reusing the
// agent transport). A node's `ref` is any target id (model/agent/pipeline — nesting).
export interface PipelineNode {
  id: string                 // unique within the pipeline
  ref: string                // a target id: model / agent / nested pipeline
  label?: string
}
export interface PipelineEdge {
  from: string               // node id, or '' = the pipeline's input
  to: string                 // node id, or '' = the pipeline's output
  when?: string              // optional route condition over the upstream output
}
export interface PipelineTargetConfig {
  mode: 'internal' | 'external'
  // internal:
  nodes?: PipelineNode[]
  edges?: PipelineEdge[]
  // external — reuses the agent transport shape:
  transport?: 'command' | 'http' | 'webhook'
  command?: string
  cwd?: string
  url?: string
  authHeader?: string
  env?: Record<string, string>
  secretRefs?: string[]
  // limits — the task aborts on the first reached (same rule as agents)
  maxDepth: number           // nesting guard
  maxNodes: number           // fan-out guard
  timeoutMs: number
  maxCostUsd?: number
  maxTokens?: number
  maxOutputBytes?: number
  lastHandshake?: AgentHealth
}

// Discriminators over the config union. A pipeline carries `mode` (agents never do), so
// it is checked FIRST — an external pipeline also has `transport`, which must not read as
// an agent.
export function isPipelineConfig(c: TargetConfig): c is PipelineTargetConfig {
  return 'mode' in c
}
export function isAgentConfig(c: TargetConfig): c is AgentTargetConfig {
  return 'transport' in c && !('mode' in c)
}

export type TargetConfig = ModelTargetConfig | AgentTargetConfig | PipelineTargetConfig

export interface Target {
  id: string
  kind: TargetKind
  name: string
  config: TargetConfig
  tags: string[]
  enabled: boolean
  createdAt: number
  updatedAt: number
}

// Narrowed views for code that works with one kind only (the model list, an agent
// editor) so it need not re-narrow the config union at every access.
export type ModelTarget = Omit<Target, 'config'> & { config: ModelTargetConfig }
export type AgentTarget = Omit<Target, 'config'> & { config: AgentTargetConfig }

// What the API hands back for a provider. `apiKey` is absent by construction,
// not by convention: the key stays on the backend and only its mask travels, so
// a frontend that tries to read one stops compiling rather than shipping it.
// The mask is a ready-to-render string; null means no key is stored.
export type ProviderView = Omit<Provider, 'apiKey'> & { apiKeyMask: string | null }

export function toProviderView({ apiKey, ...rest }: Provider): ProviderView {
  return { ...rest, apiKeyMask: maskApiKey(apiKey) }
}

// Last four characters only. Enough to tell two keys apart when you have a
// couple of them; useless to anyone who obtains it.
function maskApiKey(key: string | undefined): string | null {
  if (!key) return null
  return key.length <= 4 ? '•'.repeat(key.length) : '•'.repeat(16) + key.slice(-4)
}

// ─── Library artifacts (user-authored, stored in config.json) ────────────────

// JSON-Schema object for a tool's arguments. Kept loose — providers forward it
// near-verbatim and each has its own strictness.
export interface ToolParams {
  type: 'object'
  properties: Record<string, unknown>
  required?: string[]
}

// A user-defined tool that POSTs its arguments to an HTTP endpoint and hands the
// response back to the model. The URL is author-configured (not model-chosen),
// so it may point at localhost — same trust model as a provider baseUrl.
export interface CustomTool {
  id: string
  name: string          // the function name models call — ^[a-z0-9_]+$
  description: string
  parameters: ToolParams
  url: string           // POST endpoint (localhost allowed)
  apiKey?: string       // optional Bearer
  enabled: boolean
}

// Instruction + the tools it turns on. Selecting a skill for a run merges its
// instruction into the system prompt and its toolIds into the run's tool set.
export interface Skill {
  id: string
  name: string
  instruction: string
  toolIds: string[]     // built-in and custom tool ids this skill enables
  enabled: boolean
}

// ─── Datasets ────────────────────────────────────────────────────────────────

// One variable of a dataset's schema. `type` drives how the model's answer is
// normalized before it's compared to ground truth (dates/numbers are format-
// tolerant so a correct answer in another format isn't penalized).
export type DatasetVarType = 'text' | 'date' | 'number'

export interface DatasetVar {
  key: string           // ^[a-z0-9_]+$ — also the JSON key the model must return
  type: DatasetVarType
  desc?: string         // shown to the human; steers the model in the prompt
}

// One dataset item: a file plus its per-variable ground-truth values. In stage 1
// the item is always a file (image/PDF); ground truth is entered by hand.
export interface DatasetItem {
  id: string
  idx: number
  attachmentId: string | null
  attachment?: AttachmentMeta | null
  // The item's text input, for text-type datasets (null for file items).
  input: string | null
  // For 'code' items: the hidden test source (ground truth). The model's
  // solution is run against it; the score is the fraction of tests that pass.
  tests: string | null
  groundTruth: Record<string, string>
  // Values the trusted model proposed, awaiting human confirmation. A key here
  // that isn't yet in groundTruth renders as an AI suggestion (✦).
  aiSuggested: Record<string, string>
  createdAt: number
}

// A dataset: files + a variable schema + ground truth, scored per field against
// model output. `trustedModel` (providerId:model) is excluded from comparison
// runs so it never competes against itself.
export interface Dataset {
  id: string
  name: string
  note: string | null
  // 'files' = each item is an uploaded file; 'text'/'tools' = each item carries a
  // text `input` (a task / a tool-calling request) instead of a file; 'code' =
  // each item is a coding task whose model solution is run against hidden tests.
  type: 'files' | 'text' | 'tools' | 'code'
  // For 'code' datasets: which interpreter runs the solution. NULL otherwise.
  language: 'python' | 'javascript' | null
  schema: DatasetVar[]
  trustedModel: string | null
  // Variable types scored leniently ("это то же самое" in the review): a number
  // ignores a currency word, a date ignores prose, text ignores punctuation.
  normRules: DatasetVarType[]
  createdAt: number
  updatedAt: number
  itemCount?: number
  labeledCount?: number
  items?: DatasetItem[]
}

// One human verdict for an item of an arena run: which model answered best and,
// optionally, worst — or the item was skipped. Elo/W-L standings are derived
// from these, never stored.
export interface ArenaVerdict {
  promptIndex: number
  bestModel: string | null
  worstModel: string | null
  skipped: boolean
}

export interface ArenaStanding {
  model: string
  elo: number
  wins: number   // times picked best
  losses: number // times picked worst
}

// A registered MCP server. Selected on a run, benchy connects for the run's
// duration, lists its tools, and disconnects when the run finishes.
export interface McpServer {
  id: string
  name: string
  transport: 'stdio' | 'sse' | 'http'
  url?: string          // sse/http
  command?: string      // stdio
  apiKey?: string
  enabled: boolean
}

// Library entries carry a Bearer secret, so — exactly like ProviderView — the API
// hands back a masked view: the raw key never leaves the backend, only its mask
// travels, and a frontend that reaches for `apiKey` stops compiling.
export type CustomToolView = Omit<CustomTool, 'apiKey'> & { apiKeyMask: string | null }
export function toCustomToolView({ apiKey, ...rest }: CustomTool): CustomToolView {
  return { ...rest, apiKeyMask: maskApiKey(apiKey) }
}

export type McpServerView = Omit<McpServer, 'apiKey'> & { apiKeyMask: string | null }
export function toMcpServerView({ apiKey, ...rest }: McpServer): McpServerView {
  return { ...rest, apiKeyMask: maskApiKey(apiKey) }
}

export interface Message {
  role: 'user' | 'assistant' | 'system'
  content: string
}

export interface AttachmentMeta {
  id: string
  name: string
  mimeType: string
  size: number
}

export interface Metrics {
  ttfs: number | null
  totalTime: number | null
  inputTokens: number | null
  outputTokens: number | null
  reasoningTokens: number | null
  // How long the model spent thinking before its first answer token.
  reasoningMs: number | null
}

export type RunStatus = 'pending' | 'running' | 'done' | 'error'

// One tool the model invoked, with what it got back. Stored per result so a
// reopened dialog shows the same trace the live run did.
export interface ToolActivity {
  name: string
  args: unknown
  result: string
  isError: boolean
  ms: number
}

export interface Result {
  execution?: import('./agentRun.js').ExecutionRecord
  id: string
  runId: string
  promptIndex: number
  model: string
  providerId: string
  text: string
  // The model's thinking, kept out of `text` so the answer stays the answer.
  reasoning: string | null
  toolCalls: ToolActivity[]
  metrics: Metrics
  feedback: 'up' | 'down' | null
  error: string | null
  createdAt: number
  // Set only for results of a dataset run: per-field accuracy (matched/scored)
  // and the per-key match map. NULL/absent for ordinary runs.
  score?: number | null
  scoreDetail?: Record<string, 'match' | 'miss'> | null
  // Code runs only: per-test detail beyond match/miss — each case's error text,
  // and the execution error (compile/timeout) when the code never ran.
  codeReport?: { cases: { name: string; ok: boolean; err?: string }[]; error: string | null }
}

// ── agent trace ──
// A stored trajectory node, read back for a result. Mirrors the trace_steps row;
// `depth` is derived from the parent chain for rendering (0-based, ≤3).
export interface TraceStepRow {
  costSource?: import('./adapters/base.js').CostSource
  errorScope?: import('./adapters/base.js').TraceErrorScope
  id: string
  parentId: string | null
  depth: number
  kind: string
  name: string | null
  ms: number | null
  inputTokens: number | null
  outputTokens: number | null
  cost: number | null
  payload: string | null
  payloadTruncated: boolean
  isError: boolean
}

// ── metrics registry ──
// A metric is a named, formatted, comparable value. Built-ins resolve over existing
// `results` columns / functions at read time (never stored); only custom metrics —
// expressions over other metric keys — materialize into metric_values.
export type MetricKind = 'builtin' | 'custom'
export type MetricFormat = 'raw' | 'ms' | 's' | 'tokens' | 'usd' | 'pct'
export type MetricDirection = 'lower' | 'higher' | 'neutral'
export type MetricScope = 'answer' | 'run'
export type MetricAggregate = 'mean' | 'median' | 'p50' | 'p95' | 'min' | 'max' | 'sum'

// The uniform registry view the API returns (built-ins ∪ customs).
export interface MetricDef {
  key: string
  name: string
  kind: MetricKind
  expression: string | null       // custom only
  unit: string | null
  format: MetricFormat
  direction: MetricDirection
  scope: MetricScope
  aggregate: MetricAggregate | null
  nullable: boolean
  enabled: boolean
  // Which participant kinds this metric applies to. A target whose kind is absent
  // here is SKIPPED for the metric (a state distinct from a null value and from 0).
  appliesTo: TargetKind[]
}

// A user-defined metric row.
export interface CustomMetric {
  key: string
  name: string
  expression: string
  unit: string | null
  format: MetricFormat
  direction: MetricDirection
  scope: MetricScope
  aggregate: MetricAggregate | null
  nullable: boolean
  enabled: boolean
  sortOrder: number
  appliesTo: TargetKind[]
  createdAt: number
  updatedAt: number
}

// Per-prompt selections replace the run-level selections for that prompt.
export interface PromptSelections {
  tools: string[]
  skills: string[]
  mcp: string[]
}

export interface Run {
  id: string
  prompts: string[]
  promptSelections?: PromptSelections[]
  models: string[]
  status: RunStatus
  saved: boolean
  totalCalls: number
  completedCalls: number
  createdAt: number
  runSettings?: RunSettings
  title?: string | null
  kind: RunKind
  tools?: string[]
  systemPrompt?: string | null
  skills?: string[]
  mcp?: string[]
  // Dataset runs only: the item ids this run covered, in prompt_index order.
  // Present because subsampling breaks the prompt_index → full-item-list mapping.
  datasetItemIds?: string[]
  // Dataset runs only: the base prompt before per-item input was folded in, so a
  // subsampled run can be relaunched over the whole dataset.
  basePrompt?: string
}

// What a run's prompts[] means. 'chat' = successive turns of one conversation
// (each prompt sees the previous answers). 'batch' = independent prompts fanned
// out to every model; 'pairs' = one prompt per model. For the latter two the
// prompts were never a dialogue and must not be replayed as one.
export type RunKind = 'chat' | 'batch' | 'pairs'

export interface BenchmarkRequest {
  prompts?: string[]
  promptSelections?: PromptSelections[]
  models?: string[]
  pairs?: { prompt: string; model: string }[]
  runSettings?: RunSettings
  // Upload ids attached to the (single) prompt — v1 supports attachments only
  // in single-prompt mode, not pairs/batch
  attachments?: string[]
  // Regenerate: re-run a cell on a throwaway run that copies another turn's
  // attachments (single-prompt only), so a vision re-run keeps its image.
  cloneAttachmentsFrom?: { runId: string; promptIndex: number }
  // Tool ids the run may use (calc, fetch_url, web_search). Absent/empty ⇒ the
  // provider request goes out with no tools, exactly as before tools existed.
  // Deliberately its own field, not part of RunSettings, which is Partial<
  // ProviderDefaults> — a tool set is not a generation parameter.
  tools?: string[]
  // One system prompt prepended for every model in the run, so the comparison
  // holds the instructions constant. Absent/empty ⇒ no system message is sent.
  systemPrompt?: string
  // Selected skill ids (fold into tools + system at dispatch) and MCP-server ids
  // (registry-only for now — stored, not yet executed).
  skills?: string[]
  mcp?: string[]
}
