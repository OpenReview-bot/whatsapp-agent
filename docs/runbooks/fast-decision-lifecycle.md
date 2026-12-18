# Jev fast-decision lifecycle (#456)

Jev (TypeSafe System One) fast decisions run under an observe→decide lifecycle, modelled on
DeskcommCRM's `lib/ai/decisao/`: every task starts **observing** (shadow — it runs, records,
and never affects the turn) and only an explicit owner action promotes it to **deciding**.

## Tasks

| Task | Family | Incumbent | Deciding effect |
|---|---|---|---|
| `model_route` | replace | local orchestrator tier | Jev tier replaces the incumbent tier (model still comes from Settings) |
| `sentiment_handoff` | add | distress lexicon (EN/AR) | effective `handoff` (incumbent OR Jev) escalates the chat to a human |
| `manipulation_signal` | add | prompt-injection guard | a Jev `manipulation` verdict the guard missed escalates to a human with a security alert |

Families: `replace` (Jev outcome replaces the incumbent, incumbent is the fallback), `add`
(Jev can only raise the alert outcome, never erase an incumbent alert), `cascade` (Jev asked
only where the incumbent said no; the manipulation task records an `incumbent_covered`
coverage trace instead of calling Jev when the guard already fired).

## Lifecycle and fail-closed resolution

States: `off | observing | deciding`. The effective state is resolved fail-closed:
`deciding` requires an owner-set stored state (or `JEV_TASK_<TASK>_STATE` env override),
a configured Jev (credential + `JEV_EXTERNAL_ROUTING_ALLOWED=true` + router enabled), and a
non-observe-only task. Anything else resolves to `observing` or `off` with named blockers.

**Migration note:** before #456, configuring Jev made it decide immediately. Now tasks start
observing; promote `model_route` to `deciding` to restore the old behaviour, ideally after
reviewing shadow concordance.

## Evidence

Every run appends one row to `fast_decision_observations` (verdicts, confidence, latency,
estimated cost, coverage flag — never message text or chat ids):

- **Concordance** is measured on the effective outcome (tier / handoff / alert), not raw
  labels; coverage rows never enter the rate.
- **Coverage traces** record why Jev produced no verdict: `timeout`, `http_error`,
  `invalid_response`, `circuit_open`, `incumbent_covered`, `not_configured`, …
- A per-task **circuit breaker** opens after 5 consecutive failures (60s cooldown, one
  half-open probe); while open, the incumbent decides and calls become coverage traces.
- **Offline replay** seeds evidence before live shadow: `bun run cli fast-decisions replay`
  runs the seed fixtures and records `mode=replay` rows, shown separately from live windows.

## Promotion

Operator surfaces: dashboard (Settings → Models & providers → Jev fast decisions),
`GET /api/ai/fast-decisions`, `POST /api/ai/fast-decisions/:taskId/state` (owner session),
MCP `whatsapp_get_fast_decision_tasks` / `whatsapp_set_fast_decision_state`, and
`bun run cli fast-decisions`.

Promotion requires `confirm=true`. The checklist (≥30 compared observations in 30 days,
≥80% concordance, ≤20% coverage loss, breaker closed, Jev configured) is shown, not silently
enforced: unmet items return as blockers and the owner must send
`acknowledgeBlockers=true` to proceed. Observe-only tasks refuse `deciding` outright.

## Data minimization and egress

Only the scrubbed last customer message is sent (`scrubRoutingState`: credentials, emails,
URLs and phone numbers redacted, 1000 chars max). No credential → nothing leaves; the
endpoint must be HTTPS; a deciding call runs under a hard timeout and any failure falls
back to the incumbent. Observations store no message text and no contact identifiers.
