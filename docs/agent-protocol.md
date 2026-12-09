# benchy agent trace protocol

Make your program a benchmark participant. benchy runs it, reads the trajectory it
prints, stores it, and turns it into metrics — beside your model columns.

benchy **observes** your agent. It never runs your agent's tools or controls its
steps: you already ran them, you just tell benchy what happened.

## The wire

- **Local command:** benchy spawns your program, writes one JSON object to **stdin**
  (`{ "messages": [...], "model": "<target-id>" }`), and reads **JSONL from stdout** —
  one JSON object per line.
- **HTTP endpoint:** benchy POSTs the same body; stream **NDJSON** back
  (`Content-Type: application/x-ndjson`), one JSON object per line.

**A line that is not JSON with a known `type` is treated as an output token.** So a
plain script that just prints its answer already works — it is a valid (degraded)
participant that reports an answer but no trajectory.

## Line types

| `type` | meaning | key fields |
|---|---|---|
| `step` | a trajectory node (thinking, planning, …) | `kind` (`think`/`plan`/`retry`/`answer`), `name`, `ms` |
| `tool` | a tool your agent **already ran** | `name`, `ms`, `args`, `result`, `isError` |
| `model` | an LLM call your agent made | `model` (or `name`), `usage:{inputTokens,outputTokens,reasoningTokens}`, `cost` |
| `token` | a token of the final answer | `text` |
| `reasoning` | your agent's own thinking text | `text` |
| `error` | something went wrong | `scope`, `name` |
| `done` | final telemetry for the attempt | `usage`, optional `cancellation` for remote agents |

Common optional fields on any node: `id` (unique per attempt), `parent` (an **earlier**
`id`, or omit for a root), `ms` (self-time), `cost` (USD).

### `error.scope` — three distinct outcomes

- `tool` — a tool call failed but your agent can recover. Recorded as a step; the run
  continues. Reference the tool step with `parent` or reuse its `id` so both events count as one failed call.
- `agent` — the process died. Terminal.
- `task` — your agent reached the end and **declares failure**. Terminal, but it is a
  real answer, not a crash.

### Rules benchy enforces (never fatal)

- An `id` that repeats is reassigned; a `parent` that points forward or nowhere is
  dropped to a root (with a warning).
- Nesting deeper than 3 levels is flattened onto the nearest allowed ancestor.
- A step's payload (its non-standard fields) is capped (8 KB by default) and the
  truncation is flagged, never silently cut.
### Usage and cost

Each model event describes one call. Send the actual model name in `model`, or in
`name` for existing integrations. Report costs in USD. Benchy uses the explicit
cost when present and otherwise computes cost from known input/output usage and
the model's price table. A target ID carries no pricing information.

On `done`, each supplied usage field is authoritative for the whole attempt.
Missing fields fall back to the sum of known model-call fields. A reported zero
is valid. When there is no final field or model-call evidence, the result is null.
The same aggregation applies in handshakes, benchmark cells and pipeline stages.
Use model-call fields for budgets during execution. Terminal totals may reveal
more usage after the cost has already been incurred.

Use parent steps for grouping or inclusive rollups. If descendants report model
calls or charges, Benchy counts that underlying work and excludes the ancestor
charge and model usage. Report individual calls as sibling model events when they
are independently billable. The result cost is the known subtotal with
`complete` and source labels. An unpriced call or uncovered usage makes it
partial. With zero known charges the amount is null unless a zero cost was
observed. Stage 5.1 records `reported` and `calculated`. An independent
measurement source requires a later observation provider.

## Python — full protocol (~30 lines)

```python
import sys, json, time

def emit(obj): print(json.dumps(obj), flush=True)

req = json.loads(sys.stdin.read())            # { "messages": [...], "model": "..." }
question = req["messages"][-1]["content"]

t = time.time()
emit({"type": "step", "id": "s1", "kind": "think", "name": "read the question",
      "ms": int((time.time() - t) * 1000)})

emit({"type": "tool", "id": "s2", "parent": "s1", "name": "calculator",
      "args": {"expr": "2+2"}, "result": "4", "ms": 3})

emit({"type": "model", "id": "s3", "name": "gpt-4o",
      "usage": {"inputTokens": 42, "outputTokens": 5}, "cost": 0.0004, "ms": 900})

for tok in ["The", " answer", " is", " 4."]:
    emit({"type": "token", "text": tok})

emit({"type": "done", "usage": {"inputTokens": 42, "outputTokens": 5}})
```

## Node — full protocol

```js
const chunks = []
process.stdin.on('data', d => chunks.push(d))
process.stdin.on('end', () => {
  const req = JSON.parse(Buffer.concat(chunks).toString())
  const emit = o => process.stdout.write(JSON.stringify(o) + '\n')

  emit({ type: 'step', id: 's1', kind: 'think', name: 'read the question', ms: 4 })
  emit({ type: 'tool', id: 's2', parent: 's1', name: 'calculator',
         args: { expr: '2+2' }, result: '4', ms: 3 })
  emit({ type: 'model', id: 's3', name: 'gpt-4o',
         usage: { inputTokens: 42, outputTokens: 5 }, cost: 0.0004, ms: 900 })
  for (const t of ['The', ' answer', ' is', ' 4.']) emit({ type: 'token', text: t })
  emit({ type: 'done', usage: { inputTokens: 42, outputTokens: 5 } })
})
```

## Limits & secrets

Command, HTTP and Webhook share the same attempt deadline, step, cost and token
budget checks. `timeoutMs` defaults to 120,000 ms, including time queued for a slot.
Four transport executions or internal pipeline model stages may run concurrently.
`maxOutputBytes` defaults to 4 MiB and bounds combined command stdout/stderr or the
HTTP response. In an internal pipeline the output limit applies per stage.
`maxTokens` counts input plus output. Cost and token enforcement is best effort
over telemetry already observed. Canceling a command stops its process group on
Unix and uses the process-tree operation on Windows.

`transport: "webhook"` selects webhook explicitly. Legacy HTTP URLs containing
`/webhook` still use the webhook transport. The first configured secret is sent as
Bearer for `Authorization`, or as its raw value for a custom `authHeader` or the
default `X-Webhook-Secret`. Agent HTTP requests reject redirects. Named command
secrets are injected into the child environment. Known injected secret values are
redacted from collected output, trace fields and errors. Trusted host agents
should avoid emitting credentials from other sources and transformed secret
values.

A remote agent may send `"cancellation":"supported"` or
`"cancellation":"unsupported"` with its final event. A legacy response reports
unknown. Benchy currently closes its request or stream. The remote task can
continue running even if the agent advertises cancellation support.

Benchy retries a crash only when `retries` is positive and
`retryIdempotent: true` explicitly asserts that repeating the task is safe.
Retries share the target's deadline and remaining observed budget. Internal agent
retries are logged separately from the Benchy retry count. Each Benchy attempt
has an ID, duration, status, trace and known usage and costs. Failed attempts
contribute to total time and spending.

`GET /api/runs/:id` exposes the additive `execution` record for new agent and
pipeline results. It distinguishes technical status from evaluation status.
A declared task failure is still a completed execution and carries an error
message for existing readers. Independent evaluators arrive in Stage 5.3, so
these results are `unscored`. Existing history without execution metadata keeps
its legacy metrics.
