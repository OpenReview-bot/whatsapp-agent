/**
 * #492: the transport event catalog — one typed taxonomy for every event
 * external integrators can subscribe to, emitted once and fanned out to
 * webhook endpoints (per-endpoint filter through the durable outbox), SSE
 * (same event name + envelope), and the delivery log.
 *
 * This module is the single source of truth: `WEBHOOK_EVENTS` in
 * `src/crm/types.ts` re-exports `CATALOG_EVENT_NAMES`, endpoint validation,
 * the UI picker, and the MCP webhook tools all read this catalog.
 *
 * Envelope contract (version 1): every catalog emission carries
 * `{ event, version: 1, occurredAt, source, chatId?, data: {...} }` AND the
 * legacy payload fields at the top level, so existing consumers reading
 * `data.<field>` on the signed webhook body keep working unchanged.
 *
 * Boundary: internal-only SSE events (`draft_updated`, `agent_thought`, …)
 * stay internal; parity applies to catalog events only. `message.edited`
 * carries the corrected text only; `message.deleted` carries no text at
 * all, so retracted content never reaches integrators (#495).
 * `presence.updated` and `call.received` are defined with schemas so the
 * sibling lanes (#508/#496, #500) wire their emitters against a stable
 * contract after this catalog merges.
 */

export type CatalogSource = 'baileys' | 'meta-cloud' | 'crm';

export interface CatalogField {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'string|null';
  required?: boolean;
  /** Closed value set for string fields, when the contract is an enum. */
  values?: readonly string[];
}

export interface CatalogEntry {
  name: string;
  version: 1;
  description: string;
  sources: readonly CatalogSource[];
  fields: readonly CatalogField[];
  sample: Record<string, unknown>;
}

const chat = { name: 'chatId', type: 'string', required: true } as const;
const messageIdField = { name: 'messageId', type: 'string', required: true } as const;

export const EVENT_CATALOG = [
  {
    name: 'message.received', version: 1, sources: ['baileys', 'meta-cloud'],
    description: 'A live inbound customer message was persisted.',
    fields: [chat, { ...messageIdField, required: false }, { name: 'text', type: 'string' }, { name: 'messageType', type: 'string' }, { name: 'timestamp', type: 'number' }, { name: 'mediaKind', type: 'string' }, { name: 'mediaMimeType', type: 'string' }, { name: 'mediaFileName', type: 'string' }, { name: 'senderId', type: 'string' }, { name: 'senderName', type: 'string' }, { name: 'hasLocation', type: 'boolean' }, { name: 'hasContactCard', type: 'boolean' }, { name: 'contactCardCount', type: 'number' }, { name: 'hasLiveLocation', type: 'boolean' }],
    sample: { chatId: '201001234567@s.whatsapp.net', messageId: 'wamid.sample', text: 'Hello', messageType: 'text', timestamp: 1700000000000 },
  },
  {
    // #504 final: reactions are conversation facts a mirror must not
    // drop. messageId names the reacted-to message.
    name: 'message.reaction', version: 1, sources: ['baileys', 'meta-cloud'],
    description: 'A customer reacted to a message with an emoji, or removed their reaction (reactionRemoved).',
    fields: [chat, messageIdField, { name: 'reactionEmoji', type: 'string' }, { name: 'reactionRemoved', type: 'boolean' }, { name: 'senderId', type: 'string' }, { name: 'senderName', type: 'string' }],
    sample: { chatId: '201001234567@s.whatsapp.net', messageId: 'wamid.sample', reactionEmoji: '👍' },
  },
  {
    name: 'message.sent', version: 1, sources: ['crm', 'baileys', 'meta-cloud'],
    description: 'An outbound message was dispatched through the send ledger. Media sends carry metadata only, never bytes.',
    fields: [
      chat, { name: 'text', type: 'string' }, { name: 'status', type: 'string' }, { name: 'messageId', type: 'string' },
      { name: 'sourceKind', type: 'string' }, { name: 'sourceId', type: 'string' }, { name: 'actionKind', type: 'string' }, { name: 'mediaUrl', type: 'string' },
      // #584: metadata-only media fields for voice/file sends.
      { name: 'mediaKind', type: 'string', values: ['voice', 'audio', 'image', 'document', 'video', 'sticker'] },
      { name: 'mimetype', type: 'string' },
      { name: 'sizeBytes', type: 'number' },
      { name: 'durationSeconds', type: 'number' },
      { name: 'waveformPresent', type: 'boolean' },
      // #504 final: sticker/reaction/template mirror fields.
      { name: 'mediaFileName', type: 'string' },
      { name: 'reactionEmoji', type: 'string' },
      { name: 'reactionRemoved', type: 'boolean' },
      { name: 'reactionTargetMessageId', type: 'string' },
      { name: 'templateName', type: 'string' },
      { name: 'templateLanguage', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', text: 'Thanks for reaching out', status: 'sent' },
  },
  {
    name: 'contact.created', version: 1, sources: ['baileys', 'meta-cloud', 'crm'],
    description: 'A first live message created a new contact.',
    fields: [chat],
    sample: { chatId: '201001234567@s.whatsapp.net' },
  },
  {
    name: 'contact.stage_changed', version: 1, sources: ['crm'],
    description: 'A contact moved to a different CRM pipeline stage.',
    fields: [chat, { name: 'stage', type: 'string' }],
    sample: { chatId: '201001234567@s.whatsapp.net', stage: 'qualified' },
  },
  {
    name: 'contact.tagged', version: 1, sources: ['crm'],
    description: 'A tag was applied to a contact.',
    fields: [chat, { name: 'tag', type: 'string' }, { name: 'tags', type: 'array' }],
    sample: { chatId: '201001234567@s.whatsapp.net', tag: 'vip' },
  },
  {
    // #504: tag removal is a first-class event so label sync (Chatwoot) can
    // shrink the remote set; `tags` carries the full set after removal.
    name: 'contact.untagged', version: 1, sources: ['crm'],
    description: 'A tag was removed from a contact.',
    fields: [chat, { name: 'tag', type: 'string' }, { name: 'tags', type: 'array' }],
    sample: { chatId: '201001234567@s.whatsapp.net', tag: 'vip', tags: [] },
  },
  {
    name: 'automation.triggered', version: 1, sources: ['crm'],
    description: 'A CRM automation rule matched an inbound message.',
    fields: [chat, { name: 'ruleId', type: 'string' }, { name: 'ruleName', type: 'string' }, { name: 'selectionId', type: 'string' }],
    sample: { chatId: '201001234567@s.whatsapp.net', ruleId: 'rule-sample', ruleName: 'Welcome' },
  },
  {
    name: 'conversation.status_changed', version: 1, sources: ['crm'],
    description: 'A conversation lifecycle status transition was applied.',
    fields: [chat, { name: 'status', type: 'string' }],
    sample: { chatId: '201001234567@s.whatsapp.net', status: 'resolved' },
  },
  {
    name: 'conversation.assigned', version: 1, sources: ['crm'],
    description: 'A conversation was assigned or unassigned.',
    fields: [chat, { name: 'assignee', type: 'string|null' }],
    sample: { chatId: '201001234567@s.whatsapp.net', assignee: 'owner' },
  },
  {
    name: 'conversation.reopened', version: 1, sources: ['crm'],
    description: 'A resolved conversation reopened.',
    fields: [chat, { name: 'status', type: 'string' }, { name: 'messageId', type: 'string' }],
    sample: { chatId: '201001234567@s.whatsapp.net', status: 'open' },
  },
  {
    name: 'connection.state_changed', version: 1, sources: ['baileys'],
    description: 'The Baileys transport connection opened, is connecting, or closed.',
    fields: [
      { name: 'state', type: 'string', required: true, values: ['open', 'connecting', 'close'] },
      { name: 'rawState', type: 'string' },
      { name: 'reason', type: 'string' },
      // #494: whether socket egress rides the owner-configured proxy.
      // The proxy endpoint and credentials are never event data.
      { name: 'egress', type: 'string', values: ['direct', 'proxy'] },
    ],
    sample: { state: 'open', rawState: 'connected', egress: 'direct' },
  },
  {
    name: 'connection.qr_updated', version: 1, sources: ['baileys'],
    description: 'A fresh pairing QR or pairing code is ready (the credential itself is never sent).',
    fields: [
      { name: 'pairing', type: 'string', required: true, values: ['qr', 'pairing_code'] },
      { name: 'state', type: 'string' },
    ],
    sample: { pairing: 'qr', state: 'qr_ready' },
  },
  {
    name: 'message.receipt_updated', version: 1, sources: ['baileys'],
    description: 'A Baileys delivery receipt (delivered, read, or played) arrived for an outbound message.',
    fields: [chat, messageIdField, { name: 'receipt', type: 'string', required: true, values: ['delivered', 'read', 'played'] }],
    sample: { chatId: '201001234567@s.whatsapp.net', messageId: 'msg-sample', receipt: 'read' },
  },
  {
    name: 'message.status_changed', version: 1, sources: ['meta-cloud', 'baileys'],
    description: 'A provider message status changed (sent, delivered, read, or failed with classified error info).',
    fields: [
      chat, messageIdField,
      { name: 'status', type: 'string', required: true, values: ['sent', 'delivered', 'read', 'failed'] },
      { name: 'error', type: 'object' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', messageId: 'wamid.sample', status: 'delivered' },
  },
  {
    name: 'message.edited', version: 1, sources: ['baileys'],
    description: 'A sender edited a message; text is the corrected text (the superseded text is never emitted).',
    fields: [
      chat, messageIdField,
      { name: 'text', type: 'string', required: true },
      { name: 'editedAt', type: 'number', required: true },
      { name: 'editCount', type: 'number' },
      { name: 'sender', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', messageId: 'msg-sample', text: 'Corrected text', editedAt: 1700000000000, editCount: 1 },
  },
  {
    name: 'message.deleted', version: 1, sources: ['baileys'],
    description: 'A sender deleted a message for everyone; the retracted content is never emitted.',
    fields: [
      chat, messageIdField,
      { name: 'deletedAt', type: 'number', required: true },
      { name: 'sender', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', messageId: 'msg-sample', deletedAt: 1700000000000 },
  },
  {
    name: 'template.status_changed', version: 1, sources: ['meta-cloud'],
    description: 'A Meta message template changed approval status or quality score.',
    fields: [
      { name: 'templateName', type: 'string', required: true },
      { name: 'languageCode', type: 'string', required: true },
      { name: 'change', type: 'string', values: ['status', 'quality'] },
      { name: 'providerStatus', type: 'string' },
      { name: 'status', type: 'string' },
      { name: 'qualityScore', type: 'string' },
      { name: 'previousQualityScore', type: 'string' },
      { name: 'providerTemplateId', type: 'string' },
    ],
    sample: { templateName: 'order_update', languageCode: 'en_US', change: 'status', providerStatus: 'APPROVED' },
  },
  {
    name: 'interactive.prompt_sent', version: 1, sources: ['meta-cloud', 'baileys'],
    description: 'An interactive choice prompt was accepted by the transport (native buttons/list on Meta Cloud, numbered text on Baileys).',
    fields: [
      chat,
      { name: 'promptIntentId', type: 'string', required: true },
      { name: 'promptMessageId', type: 'string' },
      { name: 'deliveryMode', type: 'string', required: true, values: ['native', 'numbered'] },
      { name: 'promptKind', type: 'string', required: true, values: ['buttons', 'list'] },
      { name: 'choiceCount', type: 'number' },
      { name: 'state', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', promptIntentId: 'intent-sample', promptMessageId: 'wamid.sample', deliveryMode: 'native', promptKind: 'buttons', choiceCount: 2, state: 'accepted' },
  },
  {
    name: 'location.sent', version: 1, sources: ['baileys', 'meta-cloud'],
    description: 'A location message was accepted by the transport. Metadata only: whether a name/address rode along — coordinates are never event data.',
    fields: [
      chat,
      { name: 'intentId', type: 'string', required: true },
      { name: 'messageId', type: 'string' },
      { name: 'hasName', type: 'boolean' },
      { name: 'hasAddress', type: 'boolean' },
      { name: 'state', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', intentId: 'intent-sample', messageId: 'wamid.sample', hasName: true, hasAddress: true, state: 'accepted' },
  },
  {
    name: 'live-location.sent', version: 1, sources: ['baileys'],
    description: 'One owner live-location update was accepted by the transport. Metadata only: the share phase and sequence — coordinates are never event data.',
    fields: [
      chat,
      { name: 'intentId', type: 'string', required: true },
      { name: 'messageId', type: 'string' },
      { name: 'phase', type: 'string', values: ['start', 'update', 'end'] },
      { name: 'sequenceNumber', type: 'number' },
      { name: 'durationSeconds', type: 'number' },
      { name: 'hasCaption', type: 'boolean' },
      { name: 'state', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', intentId: 'intent-sample', messageId: 'wamid.sample', phase: 'start', sequenceNumber: 0, durationSeconds: 3600, hasCaption: false, state: 'accepted' },
  },
  {
    name: 'contact.sent', version: 1, sources: ['baileys', 'meta-cloud'],
    description: 'A contact-card message was accepted by the transport. Metadata only: field counts — phone numbers and emails are never event data.',
    fields: [
      chat,
      { name: 'intentId', type: 'string', required: true },
      { name: 'messageId', type: 'string' },
      { name: 'phoneCount', type: 'number' },
      { name: 'emailCount', type: 'number' },
      { name: 'hasOrganization', type: 'boolean' },
      { name: 'state', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', intentId: 'intent-sample', messageId: 'wamid.sample', phoneCount: 1, emailCount: 1, hasOrganization: true, state: 'accepted' },
  },
  {
    name: 'share.sent', version: 1, sources: ['baileys', 'meta-cloud'],
    description: 'An owner-configured location or contact card was sent by id. Metadata only: the configured source id and kind — coordinates and card fields are never event data.',
    fields: [
      chat,
      { name: 'intentId', type: 'string', required: true },
      { name: 'messageId', type: 'string' },
      { name: 'kind', type: 'string', values: ['location', 'contact'] },
      { name: 'sourceId', type: 'string' },
      { name: 'state', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', intentId: 'intent-sample', messageId: 'wamid.sample', kind: 'location', sourceId: 'cairo-main', state: 'accepted' },
  },
  {
    name: 'interactive.selection_matched', version: 1, sources: ['meta-cloud'],
    description: 'A customer tap matched a live interactive prompt and became deterministic intent.',
    fields: [
      chat,
      { name: 'messageId', type: 'string' },
      { name: 'selectedId', type: 'string', required: true },
      { name: 'selectedTitle', type: 'string' },
      { name: 'tapKind', type: 'string', values: ['button_reply', 'list_reply', 'template_button', 'text_fallback'] },
      { name: 'promptMessageId', type: 'string' },
      { name: 'promptIntentId', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', messageId: 'wamid.tap', selectedId: 'green', selectedTitle: 'Green', tapKind: 'button_reply', promptMessageId: 'wamid.prompt', promptIntentId: 'intent-sample' },
  },
  {
    name: 'interactive.selection_rejected', version: 1, sources: ['meta-cloud'],
    description: 'A customer tap did not match a live prompt (stale, expired, unknown selection, or no prompt); it never drives deterministic actions.',
    fields: [
      chat,
      { name: 'messageId', type: 'string' },
      { name: 'selectedId', type: 'string', required: true },
      { name: 'selectedTitle', type: 'string' },
      { name: 'tapKind', type: 'string', values: ['button_reply', 'list_reply', 'template_button', 'text_fallback'] },
      { name: 'status', type: 'string', required: true, values: ['unknown_selection', 'stale_prompt', 'expired_prompt', 'no_prompt'] },
      { name: 'promptMessageId', type: 'string' },
      { name: 'promptIntentId', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', messageId: 'wamid.tap', selectedId: 'yellow', selectedTitle: 'Yellow', tapKind: 'button_reply', status: 'unknown_selection', promptMessageId: 'wamid.prompt' },
  },
  {
    name: 'presence.updated', version: 1, sources: ['baileys'],
    description: 'A contact presence changed (emitter wired by #508/#496 after this catalog merges).',
    fields: [
      chat,
      { name: 'presence', type: 'string', required: true, values: ['available', 'unavailable', 'composing', 'recording', 'paused'] },
      { name: 'lastSeenAt', type: 'number' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', presence: 'composing' },
  },
  {
    name: 'call.received', version: 1, sources: ['baileys'],
    description: 'An inbound WhatsApp call was received (emitter wired by #500).',
    fields: [
      chat,
      { name: 'callId', type: 'string', required: true },
      { name: 'isVideo', type: 'boolean' },
      { name: 'status', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', callId: 'call-sample', isVideo: false },
  },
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
] as const satisfies readonly CatalogEntry[];

export type CatalogEventName = (typeof EVENT_CATALOG)[number]['name'];
export const CATALOG_EVENT_NAMES: readonly CatalogEventName[] = EVENT_CATALOG.map((entry) => entry.name);

const ENTRY_BY_NAME = new Map<string, CatalogEntry>(EVENT_CATALOG.map((entry) => [entry.name, entry]));

export function isCatalogEvent(value: unknown): value is CatalogEventName {
  return typeof value === 'string' && ENTRY_BY_NAME.has(value);
}

export function catalogEntry(name: CatalogEventName): CatalogEntry {
  const entry = ENTRY_BY_NAME.get(name);
  if (!entry) throw new Error(`Unknown catalog event: ${name}`);
  return entry;
}

/** Public catalog view for API/UI/MCP surfaces: no sample payloads, no internals. */
export function publicEventCatalog(): Array<{
  name: string; version: number; description: string; sources: readonly CatalogSource[];
  fields: Array<{ name: string; required: boolean }>;
}> {
  return EVENT_CATALOG.map((entry) => ({
    name: entry.name,
    version: entry.version,
    description: entry.description,
    sources: entry.sources,
    fields: catalogEntry(entry.name).fields.map((field) => ({ name: field.name, required: field.required === true })),
  }));
}

export function catalogSampleData(name: CatalogEventName): Record<string, unknown> {
  return { ...catalogEntry(name).sample };
}

const SECRET_KEY = /token|secret|passw|authorization|api[-_]?key|qrdataurl|pairingcode|appsecret|credential/i;

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > 4) return undefined;
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) continue;
      const clean = sanitizeValue(item, depth + 1);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  }
  return value;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Strip secret-shaped fields (tokens, QR/pairing credentials) from catalog data, recursively. */
export function sanitizeCatalogData(data: Record<string, unknown>): Record<string, unknown> {
  const clean = sanitizeValue(data, 0);
  return isRecordValue(clean) ? clean : {};
}

function fieldTypeOk(field: CatalogField, value: unknown): boolean {
  switch (field.type) {
    case 'string': return typeof value === 'string' && value.length > 0;
    case 'string|null': return value === null || typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    default: return false;
  }
}

export function validateCatalogData(
  name: CatalogEventName,
  data: Record<string, unknown>,
): { ok: true } | { ok: false; field: string } {
  for (const field of catalogEntry(name).fields) {
    const value = data[field.name];
    if (value === undefined) {
      if (field.required) return { ok: false, field: field.name };
      continue;
    }
    if (!fieldTypeOk(field, value)) return { ok: false, field: field.name };
    if (field.values && typeof value === 'string' && !field.values.includes(value)) {
      return { ok: false, field: field.name };
    }
  }
  return { ok: true };
}

export interface CatalogEnvelope {
  event: CatalogEventName;
  version: 1;
  occurredAt: string;
  source: CatalogSource;
  chatId?: string;
  data: Record<string, unknown>;
  [key: string]: unknown;
}

export function isCatalogEnvelope(value: unknown): value is CatalogEnvelope {
  if (!isRecordValue(value)) return false;
  return isCatalogEvent(value.event) && value.version === 1 &&
    typeof value.occurredAt === 'string' && isRecordValue(value.data);
}

/**
 * Build the versioned envelope. Legacy payload fields stay at the top level
 * (existing `data.<field>` readers keep working) and are mirrored under
 * `data`; envelope keys win on collision.
 */
export function buildCatalogEnvelope(
  event: CatalogEventName,
  data: Record<string, unknown>,
  { source = 'crm', occurredAtMs = Date.now() }: { source?: CatalogSource; occurredAtMs?: number } = {},
): CatalogEnvelope {
  const clean = sanitizeCatalogData(data);
  const chatId = typeof clean.chatId === 'string' ? clean.chatId : undefined;
  return {
    ...clean,
    event,
    version: 1,
    occurredAt: new Date(occurredAtMs).toISOString(),
    source,
    ...(chatId ? { chatId } : {}),
    data: clean,
  };
}

export interface CatalogEmission {
  event: CatalogEventName;
  data: Record<string, unknown>;
}

/**
 * #504: one accepted send-ledger dispatch as a catalog emission. Origin
 * fields (`sourceKind`/`sourceId`) let integrators — the Chatwoot mirror
 * above all — tell their own sends apart from everyone else's, which is
 * what makes bridge loop prevention possible without guessing.
 */
export function mapMessageSent(input: {
  chatId: string;
  text: string;
  status: string;
  messageId?: string;
  sourceKind: string;
  sourceId: string;
  /** #504 depth: media descriptor so mirrors can fetch the same image. */
  actionKind?: string;
  mediaUrl?: string;
  /** #504 final: sticker/reaction/template mirror fields. */
  mediaKind?: 'sticker';
  reactionEmoji?: string;
  /** #504 remainder: an empty-emoji reaction send removes the reaction. */
  reactionRemoved?: boolean;
  reactionTargetMessageId?: string;
  templateName?: string;
  templateLanguage?: string;
}): CatalogEmission {
  return {
    event: 'message.sent',
    data: {
      chatId: input.chatId,
      // An empty caption must omit the field: the catalog validator
      // rejects empty strings and would drop the whole emission,
      // silently unmirroring captionless media sends.
      ...(input.text ? { text: input.text } : {}),
      status: input.status,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      sourceKind: input.sourceKind, sourceId: input.sourceId,
      ...(input.actionKind ? { actionKind: input.actionKind } : {}),
      ...(input.mediaUrl ? { mediaUrl: input.mediaUrl } : {}),
      ...(input.mediaKind ? { mediaKind: input.mediaKind } : {}),
      ...(input.reactionEmoji ? { reactionEmoji: input.reactionEmoji } : {}),
      ...(input.reactionRemoved ? { reactionRemoved: true } : {}),
      ...(input.reactionTargetMessageId ? { reactionTargetMessageId: input.reactionTargetMessageId } : {}),
      ...(input.templateName ? { templateName: input.templateName } : {}),
      ...(input.templateLanguage ? { templateLanguage: input.templateLanguage } : {}),
    },
  };
}

/** #504 final: an inbound customer reaction as a catalog emission. */
export function mapMessageReaction(input: {
  chatId: string;
  messageId: string;
  reactionEmoji: string;
  /** #504 remainder: true when the customer removed their reaction. */
  reactionRemoved?: boolean;
  senderId?: string;
  senderName?: string;
}): CatalogEmission {
  return {
    event: 'message.reaction',
    data: {
      chatId: input.chatId, messageId: input.messageId,
      ...(input.reactionEmoji ? { reactionEmoji: input.reactionEmoji } : {}),
      ...(input.reactionRemoved ? { reactionRemoved: true } : {}),
      ...(input.senderId ? { senderId: input.senderId } : {}),
      ...(input.senderName ? { senderName: input.senderName } : {}),
    },
  };
}

// --- Baileys mappers -----------------------------------------------------

export interface PairingStateLike {
  state: 'disconnected' | 'connecting' | 'qr_ready' | 'pairing_code_ready' | 'connected' | 'failed';
  qrDataUrl?: string | null;
  pairingCode?: string | null;
}

/**
 * Map a Baileys pairing-state snapshot to catalog emissions. QR payloads and
 * pairing codes are pairing credentials: only the fact of an update leaves
 * the process, never the credential.
 */
export function mapBaileysPairingState(snapshot: PairingStateLike, egress: 'direct' | 'proxy' = 'direct'): CatalogEmission[] {
  switch (snapshot.state) {
    case 'connected':
      return [{ event: 'connection.state_changed', data: { state: 'open', rawState: 'connected', egress } }];
    case 'connecting':
      return [{ event: 'connection.state_changed', data: { state: 'connecting', rawState: 'connecting', egress } }];
    case 'qr_ready':
      return [
        { event: 'connection.state_changed', data: { state: 'connecting', rawState: 'qr_ready', egress } },
        { event: 'connection.qr_updated', data: { pairing: 'qr', state: 'qr_ready' } },
      ];
    case 'pairing_code_ready':
      return [
        { event: 'connection.state_changed', data: { state: 'connecting', rawState: 'pairing_code_ready', egress } },
        { event: 'connection.qr_updated', data: { pairing: 'pairing_code', state: 'pairing_code_ready' } },
      ];
    case 'disconnected':
      return [{ event: 'connection.state_changed', data: { state: 'close', rawState: 'disconnected', reason: 'disconnected', egress } }];
    case 'failed':
      return [{ event: 'connection.state_changed', data: { state: 'close', rawState: 'failed', reason: 'failed', egress } }];
    default:
      return [];
  }
}

export type BaileysReceiptKind = 'sent' | 'delivered' | 'read' | 'played';

/** Delivered/read/played are receipts; a bare server ack is a status change. */
export function mapBaileysReceipt(input: {
  chatId: string; messageId: string; receipt: BaileysReceiptKind;
}): CatalogEmission {
  if (input.receipt === 'sent') {
    return { event: 'message.status_changed', data: { chatId: input.chatId, messageId: input.messageId, status: 'sent' } };
  }
  return { event: 'message.receipt_updated', data: { chatId: input.chatId, messageId: input.messageId, receipt: input.receipt } };
}

// --- Edit/delete mappers (#495) -------------------------------------------

/** An edit emits the corrected text only; the superseded text stays in the local audit trail. */
export function mapMessageEdited(input: {
  chatId: string; messageId: string; text: string; editedAt: number; editCount?: number; sender?: string;
}): CatalogEmission {
  return {
    event: 'message.edited',
    data: {
      chatId: input.chatId, messageId: input.messageId, text: input.text, editedAt: input.editedAt,
      ...(input.editCount !== undefined ? { editCount: input.editCount } : {}),
      ...(input.sender ? { sender: input.sender } : {}),
    },
  };
}

/** A delete emits ids and timing only — never the retracted content. */
export function mapMessageDeleted(input: {
  chatId: string; messageId: string; deletedAt: number; sender?: string;
}): CatalogEmission {
  return {
    event: 'message.deleted',
    data: {
      chatId: input.chatId, messageId: input.messageId, deletedAt: input.deletedAt,
      ...(input.sender ? { sender: input.sender } : {}),
    },
  };
}

// --- Media mappers (#584 voice/file sends) --------------------------------

/** Accepted media send → message.sent with metadata-only media fields. */
export function mapMediaMessageSent(input: {
  chatId: string;
  messageId?: string;
  mediaKind: 'voice' | 'audio' | 'image' | 'document' | 'video';
  mimetype: string;
  sizeBytes: number;
  durationSeconds?: number;
  waveformPresent: boolean;
  fileName?: string;
}): CatalogEmission {
  return {
    event: 'message.sent',
    data: {
      chatId: input.chatId,
      status: 'sent',
      ...(input.messageId ? { messageId: input.messageId } : {}),
      mediaKind: input.mediaKind,
      mimetype: input.mimetype,
      sizeBytes: input.sizeBytes,
      ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
      waveformPresent: input.waveformPresent,
      ...(input.fileName ? { mediaFileName: input.fileName } : {}),
    },
  };
}

// --- Interactive mappers (#418/#431 lifecycle) ---------------------------

export function mapInteractivePromptSent(input: {
  chatId: string;
  promptIntentId: string;
  promptMessageId?: string;
  deliveryMode: 'native' | 'numbered';
  promptKind: 'buttons' | 'list';
  choiceCount: number;
  state: string;
}): CatalogEmission {
  return {
    event: 'interactive.prompt_sent',
    data: {
      chatId: input.chatId, promptIntentId: input.promptIntentId,
      ...(input.promptMessageId ? { promptMessageId: input.promptMessageId } : {}),
      deliveryMode: input.deliveryMode, promptKind: input.promptKind,
      choiceCount: input.choiceCount, state: input.state,
    },
  };
}

// --- Location / contact-card mappers (#498) ------------------------------

/** Metadata only: coordinates and contact details never ride the catalog. */
export function mapLocationSent(input: {
  chatId: string;
  intentId: string;
  messageId?: string;
  hasName: boolean;
  hasAddress: boolean;
  state: string;
}): CatalogEmission {
  return {
    event: 'location.sent',
    data: {
      chatId: input.chatId, intentId: input.intentId,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      hasName: input.hasName, hasAddress: input.hasAddress, state: input.state,
    },
  };
}

export function mapContactSent(input: {
  chatId: string;
  intentId: string;
  messageId?: string;
  phoneCount: number;
  emailCount: number;
  hasOrganization: boolean;
  state: string;
}): CatalogEmission {
  return {
    event: 'contact.sent',
    data: {
      chatId: input.chatId, intentId: input.intentId,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      phoneCount: input.phoneCount, emailCount: input.emailCount,
      hasOrganization: input.hasOrganization, state: input.state,
    },
  };
}

/** #504: owner live-share sends; phase/sequence metadata only, never coordinates. */
export function mapLiveLocationSent(input: {
  chatId: string;
  intentId: string;
  messageId?: string;
  phase: 'start' | 'update' | 'end';
  sequenceNumber: number;
  durationSeconds?: number;
  hasCaption: boolean;
  state: string;
}): CatalogEmission {
  return {
    event: 'live-location.sent',
    data: {
      chatId: input.chatId, intentId: input.intentId,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      phase: input.phase, sequenceNumber: input.sequenceNumber,
      ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
      hasCaption: input.hasCaption, state: input.state,
    },
  };
}

/** #622: source attribution for a share send; the payload itself never rides the catalog. */
export function mapShareSent(input: {
  chatId: string;
  intentId: string;
  messageId?: string;
  kind: 'location' | 'contact';
  sourceId: string;
  state: string;
}): CatalogEmission {
  return {
    event: 'share.sent',
    data: {
      chatId: input.chatId, intentId: input.intentId,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      kind: input.kind, sourceId: input.sourceId, state: input.state,
    },
  };
}

export interface InteractiveSelectionLike {
  status: 'matched' | 'unknown_selection' | 'stale_prompt' | 'expired_prompt' | 'no_prompt';
  tapKind: string;
  selectedId: string;
  selectedTitle: string;
  promptMessageId?: string;
  promptIntentId?: string;
}

/** Matched taps and rejected taps are distinct catalog events; rejected ones carry the resolver status. */
export function mapInteractiveSelection(
  chatId: string,
  messageId: string,
  selection: InteractiveSelectionLike,
): CatalogEmission {
  const data: Record<string, unknown> = {
    chatId, messageId, selectedId: selection.selectedId, selectedTitle: selection.selectedTitle,
    tapKind: selection.tapKind,
    ...(selection.promptMessageId ? { promptMessageId: selection.promptMessageId } : {}),
    ...(selection.promptIntentId ? { promptIntentId: selection.promptIntentId } : {}),
  };
  if (selection.status === 'matched') return { event: 'interactive.selection_matched', data };
  return { event: 'interactive.selection_rejected', data: { ...data, status: selection.status } };
}

// --- Meta mappers --------------------------------------------------------

export interface MetaStatusLike {
  kind: 'receipt' | 'delivery_failed';
  chatId: string;
  nativeMessageId: string;
  status?: 'sent' | 'delivered' | 'read';
  metaError?: {
    classification: string; summary: string; nextAction: string;
    code?: number; subcode?: number;
  };
}

/** Meta statuses carry ids + states only; failures add the bounded, scrubbed error classification. */
export function mapMetaStatusEvent(event: MetaStatusLike): CatalogEmission {
  if (event.kind === 'delivery_failed') {
    return {
      event: 'message.status_changed',
      data: {
        chatId: event.chatId, messageId: event.nativeMessageId, status: 'failed',
        ...(event.metaError ? {
          error: {
            classification: event.metaError.classification,
            summary: event.metaError.summary,
            nextAction: event.metaError.nextAction,
            ...(event.metaError.code !== undefined ? { code: event.metaError.code } : {}),
            ...(event.metaError.subcode !== undefined ? { subcode: event.metaError.subcode } : {}),
          },
        } : {}),
      },
    };
  }
  return {
    event: 'message.status_changed',
    data: { chatId: event.chatId, messageId: event.nativeMessageId, status: event.status ?? 'sent' },
  };
}

export interface MetaTemplateLike {
  kind: 'template_status_update' | 'template_quality_update';
  templateName: string;
  languageCode: string;
  providerStatus?: string;
  providerTemplateId?: string;
  qualityScore?: string;
  previousQualityScore?: string;
}

// --- Radar alert mappers (#465 remainder) --------------------------------

export interface RadarAlertRaisedLike {
  chatId: string;
  stage: string;
  severity: 'medium' | 'high' | 'critical';
  severityScore: number;
  alertKind: 'raised' | 'reminded' | 'escalated';
  alertSeq: number;
  risks: readonly string[];
}

/** Radar alerts carry deal metadata only; alertSeq lets consumers dedupe at-least-once delivery. */
export function mapRadarAlertRaised(input: RadarAlertRaisedLike): CatalogEmission {
  return {
    event: 'deal.at_risk',
    data: {
      chatId: input.chatId,
      stage: input.stage,
      severity: input.severity,
      severityScore: input.severityScore,
      alertKind: input.alertKind,
      alertSeq: input.alertSeq,
      risks: [...input.risks],
    },
  };
}

export interface RadarAlertResolvedLike {
  chatId: string;
  stage: string;
  severityScore: number;
  reason: 'risk_cleared' | 'deal_closed' | 'alerts_disabled';
}

export function mapRadarAlertResolved(input: RadarAlertResolvedLike): CatalogEmission {
  return {
    event: 'deal.risk_resolved',
    data: {
      chatId: input.chatId,
      stage: input.stage,
      severityScore: input.severityScore,
      reason: input.reason,
    },
  };
}

export interface ConsensusEscalatedLike {
  proposalId: string;
  votesCast: number;
  eligibleVoters: number;
  dissentRatio: number;
  cause: 'no_quorum' | 'deadline';
}

/** Consensus emissions carry tallies only; vote reasons and brief text never leave through the catalog. */
export function mapConsensusEscalated(input: ConsensusEscalatedLike): CatalogEmission {
  return {
    event: 'team.consensus_escalated',
    data: {
      proposalId: input.proposalId,
      votesCast: input.votesCast,
      eligibleVoters: input.eligibleVoters,
      dissentRatio: input.dissentRatio,
      cause: input.cause,
    },
  };
}

export interface ConsensusDissentLike {
  proposalId: string;
  winningOption: string;
  dissentRatio: number;
}

export function mapConsensusDissent(input: ConsensusDissentLike): CatalogEmission {
  return {
    event: 'team.consensus_dissent',
    data: {
      proposalId: input.proposalId,
      winningOption: input.winningOption,
      dissentRatio: input.dissentRatio,
    },
  };
}

export interface ConsensusDeadlineLike {
  proposalId: string;
  stage: 'reminded' | 'escalated' | 'parked';
  deadlineAt: number;
}

export function mapConsensusDeadline(input: ConsensusDeadlineLike): CatalogEmission {
  return {
    event: 'team.consensus_deadline',
    data: {
      proposalId: input.proposalId,
      stage: input.stage,
      deadlineAt: input.deadlineAt,
    },
  };
}

/** Template events carry name/status/quality only — never provider bodies or tokens. */
export function mapMetaTemplateEvent(event: MetaTemplateLike, normalizedStatus?: string): CatalogEmission {
  if (event.kind === 'template_quality_update') {
    return {
      event: 'template.status_changed',
      data: {
        templateName: event.templateName, languageCode: event.languageCode, change: 'quality',
        ...(event.qualityScore ? { qualityScore: event.qualityScore } : {}),
        ...(event.previousQualityScore ? { previousQualityScore: event.previousQualityScore } : {}),
        ...(event.providerTemplateId ? { providerTemplateId: event.providerTemplateId } : {}),
      },
    };
  }
  return {
    event: 'template.status_changed',
    data: {
      templateName: event.templateName, languageCode: event.languageCode, change: 'status',
      ...(event.providerStatus ? { providerStatus: event.providerStatus } : {}),
      ...(normalizedStatus ? { status: normalizedStatus } : {}),
      ...(event.providerTemplateId ? { providerTemplateId: event.providerTemplateId } : {}),
    },
  };
}
