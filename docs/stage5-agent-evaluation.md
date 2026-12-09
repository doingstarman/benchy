# Stage 5 — Agent Benchmarking & Evaluation

Stage 5 extends the existing Targets, Datasets, Pipelines, Metrics Registry and Trace Store. SQLite remains the local source of truth. Existing model paths, API contracts and historical rows must remain readable.

## Implementation and review gates

| Stage | Architecture and checklist | Acceptance |
| --- | --- | --- |
| 5.1 Reliability | Shared agent telemetry and execution boundary for handshake, standalone and pipeline runs. Persist attempts and technical outcomes separately from evaluation. Define retry safety and financial coverage. | Explicit zero survives, attempt costs accumulate, transport timeout terminates local waiting, tool failures are counted once, and model and pipeline regressions are covered. |
| 5.2 Environments | Add environment presets for trusted host, temporary workspace, optional Docker, and a remote contract. Snapshot fixtures with a fresh copy per attempt. Limit resources, egress, secrets and artifacts. Store hashes with result references and clean up on cancellation. | Two participants receive identical fixtures and independent writable state. Hidden checks and unrelated credentials stay outside the executor. |
| 5.3 Datasets and evaluators | Extend Datasets with versioned tasks, evaluator references and JSON/JSONL formats. Run independent state and trajectory evaluators against captured evidence. Separate evaluator budget, errors and scores from execution outcomes. Reuse scoring and review execution boundaries before running arbitrary checks. | A claimed success with missing state fails independent evaluation. Evidence, evaluator version and thresholds reproduce the decision. |
| 5.4 Protocol and SDK | Evolve JSONL with optional correlation IDs, version and capabilities. Add Python and TypeScript SDKs, plain-output compatibility and one tested integration. Verify runtime documentation and record degraded telemetry before adding each adapter. | A supported runtime completes a benchmark headlessly and exposes its actual capabilities. |
| 5.5 Experiments | Persist a validated matrix, versioned snapshots, repeats, budget, cancellation and resumable scheduling. Reuse the Metrics Registry. Document Pass@k and Pass^k estimators and sample coverage. | Compare one model across runtimes and differing complete systems. Resume without repeating completed cells and exclude infrastructure failures according to the selected policy. |
| 5.6 Observability | Optional LiteLLM and trace provider interfaces with attempt correlation, observed coverage, exports and cost analytics. | Reconcile independently measured costs for covered calls and identify uncovered calls explicitly. |
| 5.7 UI and reporting | Extend existing EN/RU controls and results with environments, evaluators, experiments, artifacts and trace comparisons. Add quality/cost/latency charts, error breakdowns and sanitized CSV/JSON/JSONL/HTML exports. | Reports distinguish unknown and inapplicable values and reproduce the saved experiment configuration without credentials. |

## Stage 5.1 implementation checklist

- [x] Define field-wise final usage precedence and shared per-attempt aggregation.
- [x] Resolve model pricing per call and report cost provenance and coverage.
- [x] Persist Benchy attempt IDs, trajectories, timing and costs. Require explicit idempotency before automatic retries.
- [x] Apply transport deadlines, step, cost, token and output limits, concurrency and cancellation. Treat telemetry budgets as best effort.
- [x] Separate technical status from evaluator outcomes. Count recoverable tool errors once per call.
- [x] Run type checking, the full suite and the build. Keep release outputs out of the feature branch.

## End-to-end acceptance

Create a small source fixture with a fix task and a hidden test harness. Connect two runtimes to a compatible model. Run three clean attempts per runtime, verify actual task successes using hidden tests, and compare persisted Git diffs, trajectories, reliability, timing and costs. Export the report and reproduce the run from its saved configuration. This scenario depends on environments, evaluators and experiments.

Each stage gets its own feature branch and review. Release artifacts are handled separately.

## Stage 5.1 review procedure

1. Run `npm run lint`, `npm test` and `npm run build` on Node.js 22.
2. Connect `python3 examples/agents/demo.py` as a command agent and run its handshake. Execute a benchmark and inspect `GET /api/runs/<runId>` and `GET /api/results/<resultId>/trace`. The final usage should agree with the demo's terminal event and the result should be unscored.
3. Exercise multiple models, partial cost, safe retry, custom authentication and stalled HTTP with `npm test -- src/test/agents.test.ts src/test/pipelines.test.ts src/test/stop.test.ts`. These fixtures use Fastify, SQLite, HTTP and real child processes.
4. Review the attempt IDs, reported cost coverage and failure status on saved results. Failed attempt traces remain readable. Budget enforcement can stop local waiting after an overage has been observed. It cannot retroactively prevent the charge.

The initial suite on `884fd4f` had 633 passing tests and two failures. The stop test queried for a result row that existed before the first token. The frontend prompt-variant test observed a character-order mismatch on that run. Stage 5.1 waits for the streamed token in the stop test and restores the batch textarea caret before the next input. The final run passed all 650 tests in 60 files. Type checking and the production build also passed. The build ran in a temporary copy.

## Stage 5.1 file map

| Area | Files |
| --- | --- |
| Execution and accounting | `src/agentRun.ts`, `src/agentTelemetry.ts`, `src/api/benchmark.ts` |
| Transport and protocol | `src/adapters/base.ts`, `agent-http.ts`, `google.ts`, `http-json.ts`, `protocol.ts`, `script.ts`, `webhook.ts` |
| Storage and API | `src/db/index.ts`, `src/db/schema.sql`, `src/traceStore.ts`, `src/types.ts`, `src/api/dashboard.ts`, `runs.ts`, `targets.ts` |
| Existing UI | `frontend/src/api.ts`, `i18n.ts`, `components/ResponseCard.tsx`, `pages/Agents.tsx`, `NewRun.tsx`, `Pipelines.tsx`, `Results.tsx` |
| Regression coverage | `src/adapters/script.test.ts`, `src/test/agents.test.ts`, `pipelines.test.ts`, `stop.test.ts` |
| Documentation | `docs/stage5-agent-evaluation.md`, `docs/agent-protocol.md`, `docs/roadmap.md` |
