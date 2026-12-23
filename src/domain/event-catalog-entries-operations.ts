import type { CatalogEntry } from './event-catalog';
import { chat } from './event-catalog-fields';

/** #270: Deal, team, executive, flywheel, budget, outbound, verification and status events. Part of EVENT_CATALOG, in catalog order. */
export const OPERATIONS_EVENTS = [
  {
    name: 'deal.at_risk', version: 1, sources: ['crm'],
    description: 'A sales deal crossed the owner radar-alert threshold and an executive alert was raised, reminded or escalated. Metadata only: stage, severity band, score and risk codes — never customer text.',
    fields: [
      chat,
      { name: 'stage', type: 'string', required: true, values: ['discovery', 'value_framing', 'objection_handling', 'closing'] },
      { name: 'severity', type: 'string', required: true, values: ['medium', 'high', 'critical'] },
      { name: 'severityScore', type: 'number', required: true },
      { name: 'alertKind', type: 'string', required: true, values: ['raised', 'reminded', 'escalated'] },
      { name: 'alertSeq', type: 'number' },
      { name: 'risks', type: 'array' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', stage: 'closing', severity: 'high', severityScore: 4.2, alertKind: 'raised', alertSeq: 1, risks: ['cooling'] },
  },
  {
    name: 'deal.risk_resolved', version: 1, sources: ['crm'],
    description: 'An active radar alert resolved: the risk cleared, the deal closed, or the owner disabled radar alerts.',
    fields: [
      chat,
      { name: 'stage', type: 'string' },
      { name: 'severityScore', type: 'number' },
      { name: 'reason', type: 'string', required: true, values: ['risk_cleared', 'deal_closed', 'alerts_disabled'] },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', stage: 'closing', severityScore: 1.1, reason: 'risk_cleared' },
  },
  {
    name: 'team.consensus_escalated', version: 1, sources: ['crm'],
    description: 'A team consensus proposal ended without quorum and escalated to the CEO with a mediation brief. Metadata only: proposal id, vote counts and dissent ratio — never vote reasons or brief text.',
    fields: [
      { name: 'proposalId', type: 'string', required: true },
      { name: 'votesCast', type: 'number' },
      { name: 'eligibleVoters', type: 'number' },
      { name: 'dissentRatio', type: 'number' },
      { name: 'cause', type: 'string', values: ['no_quorum', 'deadline'] },
    ],
    sample: { proposalId: 'prop-sample', votesCast: 4, eligibleVoters: 4, dissentRatio: 0.5, cause: 'no_quorum' },
  },
  {
    name: 'team.consensus_dissent', version: 1, sources: ['crm'],
    description: 'A team consensus proposal reached quorum while the heaviest dissenter named a blocker (consensus_reached_with_dissent). Metadata only: the blocker text stays in the CEO notice, never in the catalog payload.',
    fields: [
      { name: 'proposalId', type: 'string', required: true },
      { name: 'winningOption', type: 'string' },
      { name: 'dissentRatio', type: 'number' },
    ],
    sample: { proposalId: 'prop-sample', winningOption: 'keep', dissentRatio: 0.33 },
  },
  {
    name: 'team.consensus_deadline', version: 1, sources: ['crm'],
    description: 'A team consensus proposal moved along its deadline ladder: reminded before the deadline, escalated at it, or parked safely after escalation. Metadata only.',
    fields: [
      { name: 'proposalId', type: 'string', required: true },
      { name: 'stage', type: 'string', required: true, values: ['reminded', 'escalated', 'parked'] },
      { name: 'deadlineAt', type: 'number' },
    ],
    sample: { proposalId: 'prop-sample', stage: 'reminded', deadlineAt: 1700000000000 },
  },
  {
    name: 'executive.contract_updated', version: 1, sources: ['crm'],
    description: 'The CEO edited a delegation contract; its revision bumped and one employee re-briefing is owed. Metadata only: revision numbers, changed field names and policy bands — never contract text.',
    fields: [
      chat,
      { name: 'taskKey', type: 'string', required: true },
      { name: 'revision', type: 'number', required: true },
      { name: 'previousRevision', type: 'number' },
      { name: 'changedFields', type: 'array' },
      { name: 'criticality', type: 'string', values: ['low', 'normal', 'high'] },
      { name: 'authority', type: 'string', values: ['report_only', 'decide_within_scope', 'needs_ceo_approval'] },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', taskKey: 'command:ceo:1', revision: 2, previousRevision: 1, changedFields: ['dueAt'], criticality: 'high', authority: 'needs_ceo_approval' },
  },
  {
    name: 'executive.task_escalated', version: 1, sources: ['crm'],
    description: 'A delegated task escalated to the CEO: nudges exhausted, a check-in unanswered, repeated missed commitments, or the contract deadline passed. Metadata only: cause, counts and policy bands — never task or contract text.',
    fields: [
      chat,
      { name: 'taskKey', type: 'string', required: true },
      { name: 'cause', type: 'string', required: true, values: ['nudges_exhausted', 'check_in_unanswered', 'repeated_misses', 'contract_overdue'] },
      { name: 'nudgeCount', type: 'number' },
      { name: 'criticality', type: 'string', values: ['low', 'normal', 'high', 'none'] },
      { name: 'revision', type: 'number' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', taskKey: 'command:ceo:1', cause: 'contract_overdue', nudgeCount: 0, criticality: 'high', revision: 2 },
  },
  {
    name: 'flywheel.verdict_recorded', version: 1, sources: ['crm'],
    description: 'The live flywheel judge recorded a verdict on a completed turn (#458). Metadata only: dimension and verdict, never customer text.',
    fields: [
      { name: 'verdictId', type: 'string', required: true },
      { name: 'dimension', type: 'string', required: true, values: ['memory_hygiene', 'grounding', 'tone', 'claim_safety', 'handoff_quality'] },
      { name: 'verdict', type: 'string', required: true, values: ['yes', 'no', 'unknown'] },
    ],
    sample: { verdictId: 'verdict-sample', dimension: 'grounding', verdict: 'no' },
  },
  {
    name: 'flywheel.proposal_created', version: 1, sources: ['crm'],
    description: 'The flywheel distiller created a scoped improvement proposal from judged failures (#458). Proposals never apply themselves; slice 2 is human-gated.',
    fields: [
      { name: 'proposalId', type: 'string', required: true },
      { name: 'failureClass', type: 'string', required: true },
    ],
    sample: { proposalId: 'proposal-sample', failureClass: 'grounding.ungrounded_assertion' },
  },
  {
    name: 'flywheel.proposal_reviewed', version: 1, sources: ['crm'],
    description: 'The owner reviewed a flywheel proposal in the Evolution panel (#458): marked reviewed or rejected.',
    fields: [
      { name: 'proposalId', type: 'string', required: true },
      { name: 'state', type: 'string', required: true, values: ['reviewed', 'rejected'] },
    ],
    sample: { proposalId: 'proposal-sample', state: 'reviewed' },
  },
  {
    name: 'flywheel.proposal_applied', version: 1, sources: ['crm'],
    description: 'The owner approved a flywheel proposal into a live surface (#458 slice 2): a new prompt version, a workbook rule, a brand-knowledge entry, or a router tier preference. Metadata only, never customer text.',
    fields: [
      { name: 'proposalId', type: 'string', required: true },
      { name: 'lessonId', type: 'string', required: true },
      { name: 'mechanism', type: 'string', required: true, values: ['prompt_version', 'workbook_rule', 'knowledge_entry', 'router_preference'] },
      { name: 'failureClass', type: 'string', required: true },
    ],
    sample: { proposalId: 'proposal-sample', lessonId: 'lesson-sample', mechanism: 'prompt_version', failureClass: 'grounding.ungrounded_assertion' },
  },
  {
    name: 'flywheel.lesson_reverted', version: 1, sources: ['crm'],
    description: 'The owner reverted an applied flywheel lesson (#458 slice 2): prompt pointer moved back, workbook rule removed, knowledge source retired, or router tier preference deactivated.',
    fields: [
      { name: 'proposalId', type: 'string', required: true },
      { name: 'lessonId', type: 'string', required: true },
      { name: 'mechanism', type: 'string', required: true, values: ['prompt_version', 'workbook_rule', 'knowledge_entry', 'router_preference'] },
    ],
    sample: { proposalId: 'proposal-sample', lessonId: 'lesson-sample', mechanism: 'workbook_rule' },
  },
  {
    name: 'flywheel.lesson_regression_flagged', version: 1, sources: ['crm'],
    description: 'The flywheel judge flagged an applied lesson whose failure-class rate worsened after apply (#458 slice 2). Flag only: rollback stays the owner decision.',
    fields: [
      { name: 'proposalId', type: 'string', required: true },
      { name: 'lessonId', type: 'string', required: true },
      { name: 'failureClass', type: 'string', required: true },
    ],
    sample: { proposalId: 'proposal-sample', lessonId: 'lesson-sample', failureClass: 'grounding.ungrounded_assertion' },
  },
  {
    name: 'flywheel.handoff_recorded', version: 1, sources: ['crm'],
    description: 'A turn handed the conversation to a human and the flywheel recorded it for handoff-quality judging (#458 slice 3). Metadata only: the handoff reason, never customer text.',
    fields: [
      { name: 'reason', type: 'string', required: true },
    ],
    sample: { reason: 'sentiment_handoff' },
  },
  {
    name: 'flywheel.handoff_resolved', version: 1, sources: ['crm'],
    description: 'A recorded handoff resolved from later chat activity (#458 slice 3): the human replied or the agent resumed.',
    fields: [
      { name: 'handoffId', type: 'string', required: true },
      { name: 'outcome', type: 'string', required: true, values: ['human_replied', 'agent_resumed', 'abandoned'] },
      { name: 'reason', type: 'string', required: true },
    ],
    sample: { handoffId: 'handoff-sample', outcome: 'human_replied', reason: 'sentiment_handoff' },
  },
  {
    name: 'budget.exhausted', version: 1, sources: ['baileys'],
    description: 'An agent-initiated send was held because the number exhausted its outbound budget for a rolling window; it resumes when the window refills. Metadata only: window, usage, budget and refill time.',
    fields: [
      { name: 'accountKey', type: 'string', required: true },
      { name: 'window', type: 'string', required: true, values: ['minute', 'hour', 'day'] },
      { name: 'used', type: 'number' },
      { name: 'budget', type: 'number' },
      { name: 'retryAt', type: 'number' },
    ],
    sample: { accountKey: 'baileys:default', window: 'day', used: 1000, budget: 1000, retryAt: 1700086400000 },
  },
  {
    name: 'outbound.paused', version: 1, sources: ['baileys'],
    description: 'Proactive (agent-initiated) sends on the number paused, manually or automatically on a ban-risk signal. Customer replies keep flowing; the owner resumes explicitly.',
    fields: [
      { name: 'accountKey', type: 'string', required: true },
      { name: 'reason', type: 'string', required: true, values: ['manual', 'opt_out_spike', 'disconnect_spike', 'restriction', 'low_reply_rate'] },
      { name: 'pausedBy', type: 'string' },
      { name: 'pausedAt', type: 'number' },
    ],
    sample: { accountKey: 'baileys:default', reason: 'opt_out_spike', pausedBy: 'auto', pausedAt: 1700000000000 },
  },
  {
    name: 'outbound.resumed', version: 1, sources: ['baileys'],
    description: 'A paused number resumed proactive sends; held initiated sends dispatch again.',
    fields: [
      { name: 'accountKey', type: 'string', required: true },
      { name: 'resumedBy', type: 'string' },
      { name: 'resumedAt', type: 'number' },
    ],
    sample: { accountKey: 'baileys:default', resumedBy: 'owner', resumedAt: 1700003600000 },
  },
  {
    name: 'contact.verification_updated', version: 1, sources: ['baileys', 'crm'],
    description: 'A contact onWhatsApp verification verdict was recorded or flipped (registration status only, never message content).',
    fields: [
      chat,
      { name: 'status', type: 'string', required: true, values: ['on_whatsapp', 'not_on_whatsapp'] },
      { name: 'previousStatus', type: 'string', values: ['on_whatsapp', 'not_on_whatsapp'] },
      { name: 'source', type: 'string', required: true, values: ['onwhatsapp', 'inbound', 'send_accepted', 'send_receipt', 'manual'] },
      { name: 'lidJid', type: 'string' },
      { name: 'checkedAt', type: 'number' },
      { name: 'expiresAt', type: 'number' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', status: 'not_on_whatsapp', previousStatus: 'on_whatsapp', source: 'onwhatsapp', checkedAt: 1700000000000, expiresAt: 1700604800000 },
  },
  {
    name: 'status.scheduled', version: 1, sources: ['baileys', 'crm'],
    description: 'A WhatsApp Status post was created or rescheduled for a contact segment (#499).',
    fields: [
      { name: 'postId', type: 'string', required: true },
      { name: 'kind', type: 'string', values: ['text', 'image', 'video'] },
      { name: 'scheduledAt', type: 'number' },
    ],
    sample: { postId: 'status-sample', kind: 'text', scheduledAt: 1700000000000 },
  },
  {
    name: 'status.posted', version: 1, sources: ['baileys'],
    description: 'A WhatsApp Status post landed for its resolved audience (#499).',
    fields: [
      { name: 'postId', type: 'string', required: true },
      { name: 'kind', type: 'string', values: ['text', 'image', 'video'] },
      { name: 'audienceCount', type: 'number' },
      { name: 'expiresAt', type: 'number' },
    ],
    sample: { postId: 'status-sample', kind: 'image', audienceCount: 42, expiresAt: 1700086400000 },
  },
  {
    name: 'status.expired', version: 1, sources: ['baileys'],
    description: 'A WhatsApp Status post reached the end of its 24-hour visibility window (#499).',
    fields: [
      { name: 'postId', type: 'string', required: true },
      { name: 'kind', type: 'string', values: ['text', 'image', 'video'] },
    ],
    sample: { postId: 'status-sample', kind: 'text' },
  },
  {
    name: 'status.deleted', version: 1, sources: ['baileys', 'crm'],
    description: 'A live WhatsApp Status post was deleted by the operator (#499).',
    fields: [
      { name: 'postId', type: 'string', required: true },
      { name: 'kind', type: 'string', values: ['text', 'image', 'video'] },
    ],
    sample: { postId: 'status-sample', kind: 'video' },
  },
  {
    name: 'status.failed', version: 1, sources: ['baileys', 'crm'],
    description: 'A WhatsApp Status post failed terminally before or during dispatch; reason is a stable failure code (#499).',
    fields: [
      { name: 'postId', type: 'string', required: true },
      { name: 'kind', type: 'string', values: ['text', 'image', 'video'] },
      { name: 'reason', type: 'string' },
    ],
    sample: { postId: 'status-sample', kind: 'text', reason: 'empty_audience' },
  },
] as const satisfies readonly CatalogEntry[];
