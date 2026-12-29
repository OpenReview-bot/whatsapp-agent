# Conversation SLA escalation ladder (#899)

The SLA escalation ladder watches held and handed-off conversations (`pending`,
`human` mode, active held draft, or assigned unresolved chats) without sending
any customer-facing message.

## Sweep & Anchor Rules

- Deadlines (`pickup`, `first_response`, `resolution`, `escalation`, `expiry`)
  are computed through `src/domain/zoned-time.ts` in the configured IANA
  timezone and optional working-hours window.
- Escalation strictly anchors at the customer's last message: it does not fire
  when there is no outstanding customer question or when a human already replied
  after the anchor.
- Sweeps ride the existing `FollowUpAutopilot` tick (no parallel timer) and
  deduplicate owner/roster notifications via `conversation_sla_notifications`.
- Logs and notifications contain only hashed chat references (`hashChatId`),
  never raw customer text or phone numbers.

## Environment Flags

Both flags default off:

- `SLA_AUTO_RESUME_ENABLED` (`1` to allow expiry auto-resume): even when set,
  auto-resume only switches a `human`-mode chat back to `autopilot` after
  expiry if the owner setting `autoResumeAutopilot` is also enabled.
- `SLA_AUTO_RESUME_KILL_SWITCH` (`1` to force-disable auto-resume regardless of
  the flag or owner setting).
