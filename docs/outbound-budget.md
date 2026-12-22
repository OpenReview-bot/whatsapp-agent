# Outbound budget & number health (#257)

Baileys is the default transport, so ban-risk controls are a core feature.
The outbound budget gate (`src/domain/outbound-budget.ts`) is the shared
policy layer every agent-initiated send passes through: broadcasts,
executive sends, proactive follow-ups and MCP initiation all count against
one per-number budget. Customer replies are never gated — ban risk
concentrates in initiation — but they are counted separately so the
number-health read model stays truthful.

The gate is **off by default**. Enabling it (Settings → Number health &
outbound budget, or `outboundGateEnabled` via the persona settings tools)
turns on, with conservative defaults:

- **Budgets** — initiated sends per rolling minute/hour/day (30 / 300 /
  1000). Exceeding a window *holds* the send: it stays queued with the
  reason `outbound_budget_exceeded` in its ledger events and dispatches
  when the window refills. Campaigns pause with recipients intact.
- **Warm-up** — a newly paired number starts at 10% of its budget and
  ramps linearly to 100% over 14 days (age from first pairing/first
  dispatch). Both the start share and the ramp length are configurable.
- **Eligibility** — initiated sends reach only contacts with prior inbound
  history or explicit opt-in (template consent counts). Cold outreach
  requires the explicit `outboundAllowColdOutreach` owner setting; a
  refused send fails with `outbound_ineligible_cold` recorded.
- **Auto-pause** — proactive sends pause (replies keep flowing) on an
  opt-out spike, repeated unexpected disconnects, a transport restriction
  signal, or a low reply rate across initiated chats. Resuming is manual:
  dashboard button, `POST /api/outbound/resume`, or the
  `whatsapp_resume_outbound` MCP tool. Held sends dispatch on resume.
- **Owner alert** — an automatic pause also sends the owner one WhatsApp
  message (to the CEO phone set in executive settings), in the persona
  language, naming the reason and saying that replies continue. A manual
  pause sends nothing. The owner's own chat is never held or counted by
  the gate, so the alert gets through while the pause is in force. With no
  owner number set, the alert is skipped and logged.

Counters are durable (SQLite beside the send ledger), keyed per transport
account and recorded once per intent at transport acceptance, so restarts
and retries never reset or double-count a window.

Surfaces:

- `GET /api/outbound/health`, `POST /api/outbound/pause`,
  `POST /api/outbound/resume`; the same health rides `/api/status`.
- MCP: `whatsapp_get_outbound_health`, `whatsapp_pause_outbound`,
  `whatsapp_resume_outbound`.
- Catalog events: `budget.exhausted`, `outbound.paused`,
  `outbound.resumed` (webhooks + SSE).
- Dashboard: the number-health panel in assistant settings.

Meta Cloud numbers are governed by Meta's own messaging tiers: the budget
records Meta sends for visibility but never gates them (see the
`outbound-budget` capability row).

Limits reduce ban risk; they do not remove it. WhatsApp may still restrict
a number whose outreach pattern looks abusive even inside these budgets.
