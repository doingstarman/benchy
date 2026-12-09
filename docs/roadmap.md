# benchy — roadmap & backlog

Status of the `targets` (participants) line of work and everything still open, specced
to a level you can pick up and execute. Companion to [agents.md](../agents.md) (arch) and
the stage history in memory. Each open item lists **goal / scope / approach + files /
done-when**. Legend: ✅ shipped · 🅿️ parked · ⬜ open · 🔒 needs a product spec from you.

---

## Shipped

- ✅ **Stage 1 — targets registry + Models screen** (`585db5c`). A target = a benchmark
  participant (base model + overrides), persisted. `targets` table, CRUD, `/models`.
- ✅ **Stage 2 — metrics registry** (`23e5122`). Built-ins in code over existing columns;
  custom metrics = expressions materialized into `metric_values`. Settings subsection.
- ✅ **Stage 3 — agents** (`99ef3cc`). A user's program as a participant: trace protocol,
  `kind='agent'` targets + secrets-by-name, handshake, `trace_steps`, `runAgentCell`, 5
  agent metrics + `appliesTo`, Agents page, `TraceView`, live agent column in /run, trace
  in reopened results. Docs + examples.
- ✅ **Stage 3 finish — agent-vs-model table** (`a6334fc`). Results surface where model and
  agent columns share metric rows; not-applicable = hatched cell (distinct from `—`/`0`),
  "trajectory metrics — agents only" sub-header, process dot + score chip on two axes.
  Client-side via the pure resolver; `lib/metricsView.ts` + `ParticipantCompare.tsx`.
- ✅ **Agent health dot** (`c6e6613`). Handshake persists its outcome as `lastHandshake` on
  the (value-free) agent config; the list shows green (full/degraded) / red (crashed) /
  muted (unverified). Diagnostic only — never disables the agent.
- ✅ **Agent metrics in ResponseCard** (`04452da`). `AgentMetricsBar` (steps/tools/cost/time)
  replaces the model `MetricsBar` for agent results, derived from the fetched trace.
- ✅ **Test flake hardening** (`f9de236`). Raised the `/api/version` test timeout (two 5s
  GitHub fetches vs a 5s default) and isolated `mock-dev-only` teardown so ordering can't
  leak.

---

## Current and planned

- **Stage 4 — Pipelines shipped.** Internal DAG orchestration, routing, nested participants and external trace transports share Targets and the Trace Store. The Pipelines page and handshake are active. See [Stage 4](stage4-pipelines.md).
- **Dashboard shipped.** The active Dashboard summarizes runs and results through the dashboard API.
- **Stage 5 — Agent Benchmarking & Evaluation.** Stage 5.1 is the active reliability milestone. Environments, independent evaluators, SDK integrations, experiments, observability and expanded reporting follow in order. See [the Stage 5 specification](stage5-agent-evaluation.md).

---

## Parked  🅿️

### 6. Metrics in context (display)  🅿️
Built then reverted at your request (option A: keep only the Settings registry, show custom
metrics nowhere). Recoverable at tag `parked/metrics-in-context` (`b5cba36`). If revived,
likely lands on a Results/comparison surface, NOT the live compose view. Related deferred
display work that would ride with it: per-run metric columns in the ResultsDb list, the
DatasetDetail score matrix, the Models target-row delta, an `AnalyticsSummary` extension.

---

## Code health / small polish  ⬜

- **script adapter — no command quoting.** Per spec (`shell:false`) the command is split on
  whitespace, so a path with spaces needs `cwd` + a relative command. If that bites in
  practice, add minimal quote-aware splitting (still no shell). File: `src/adapters/script.ts`.
- **Datasets — small Results polish** (carried over from the datasets stage).
- **Release ritual note.** `check-release`'s `lastSource` excludes test files, so a test-only
  tip commit false-fails "predates source"; keep a non-test commit as the tip before `npm
  pack` (or reorder). Documented here so the next release doesn't re-hit it.

---
