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
    name: 'dossier.fact_retracted', version: 1, sources: ['crm'],
    description: 'A dossier fact or commitment stopped asserting its text because its source message was edited or deleted; the retracted text is never emitted.',
    fields: [
      chat,
      { name: 'recordId', type: 'string', required: true },
      { name: 'kind', type: 'string', required: true, values: ['fact', 'commitment'] },
      { name: 'reason', type: 'string', required: true, values: ['source_edited', 'source_deleted', 'support_vanished', 'operator'] },
      { name: 'sourceMessageId', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', recordId: 'fact-sample', kind: 'fact', reason: 'source_deleted', sourceMessageId: 'msg-sample' },
  },
  {
    name: 'dossier.fact_reextracted', version: 1, sources: ['crm'],
    description: 'Dossier re-extraction over corrected text resolved stale facts: counts of reactivated, retracted and newly added records.',
    fields: [
      chat,
      { name: 'reactivated', type: 'number', required: true },
      { name: 'retracted', type: 'number', required: true },
      { name: 'added', type: 'number', required: true },
      { name: 'triggerMessageId', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', reactivated: 1, retracted: 1, added: 1, triggerMessageId: 'msg-sample' },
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
    name: 'reply.correction_flagged', version: 1, sources: ['baileys'],
    description: 'A customer edited or deleted a message after an agent reply to it was delivered (#624). Ids only: no message text. action is flag (informational reply) or draft_correction (a commitment rested on it; a correction draft waits for the owner).',
    fields: [
      chat, messageIdField,
      { name: 'kind', type: 'string', required: true, values: ['edit', 'delete'] },
      { name: 'action', type: 'string', required: true, values: ['flag', 'draft_correction'] },
      { name: 'replyIntentIds', type: 'array', required: true },
      { name: 'commitmentCount', type: 'number', required: true },
      { name: 'draftId', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', messageId: 'msg-sample', kind: 'edit', action: 'flag', replyIntentIds: ['intent-sample'], commitmentCount: 0 },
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
    name: 'interactive.selection_matched', version: 1, sources: ['meta-cloud', 'baileys'],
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
    name: 'interactive.selection_rejected', version: 1, sources: ['meta-cloud', 'baileys'],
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
    name: 'poll.created', version: 1, sources: ['baileys'],
    description: 'A native WhatsApp poll was accepted by the Baileys transport and registered for vote aggregation.',
    fields: [
      chat,
      { name: 'pollMessageId', type: 'string', required: true },
      { name: 'pollIntentId', type: 'string' },
      { name: 'question', type: 'string' },
      { name: 'optionCount', type: 'number' },
      { name: 'selectableCount', type: 'number' },
      { name: 'state', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', pollMessageId: 'wamid.poll', pollIntentId: 'intent-sample', question: 'Which slot?', optionCount: 3, selectableCount: 1, state: 'accepted' },
  },
  {
    name: 'poll.voted', version: 1, sources: ['baileys'],
    description: 'A decrypted poll vote was applied (new or changed selection) and became deterministic intent; tallies reflect the vote.',
    fields: [
      chat,
      { name: 'pollMessageId', type: 'string', required: true },
      { name: 'voterJid', type: 'string', required: true },
      { name: 'selectedOptions', type: 'array' },
      { name: 'selectedIndexes', type: 'array' },
      { name: 'previousIndexes', type: 'array' },
      { name: 'totalVoters', type: 'number' },
      { name: 'tallies', type: 'array' },
      { name: 'votedAtMs', type: 'number' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', pollMessageId: 'wamid.poll', voterJid: '201000009999@s.whatsapp.net', selectedOptions: ['Morning'], selectedIndexes: [0], previousIndexes: [], totalVoters: 1, tallies: [{ index: 0, votes: 1 }], votedAtMs: 1700000000000 },
  },
  {
    name: 'poll.closed', version: 1, sources: ['baileys'],
    description: 'A poll closed (owner action or expiry); the tally in this event is final and later votes are never counted.',
    fields: [
      chat,
      { name: 'pollMessageId', type: 'string', required: true },
      { name: 'reason', type: 'string', required: true, values: ['owner', 'expired'] },
      { name: 'totalVoters', type: 'number' },
      { name: 'tallies', type: 'array' },
      { name: 'closedAt', type: 'number' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', pollMessageId: 'wamid.poll', reason: 'expired', totalVoters: 2, tallies: [{ index: 0, votes: 2 }], closedAt: 1700000000000 },
  },
  {
    name: 'presence.updated', version: 1, sources: ['baileys'],
    description: 'A contact presence changed; emitted on transitions by the Baileys presence listener (#496).',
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
    name: 'group.metadata_changed', version: 1, sources: ['baileys'],
    description: 'A group metadata refresh found drift against the stored snapshot (subject, settings, roster, self role). The invite code itself is never event data.',
    fields: [
      chat,
      { name: 'changedFields', type: 'array', required: true },
      { name: 'subject', type: 'string' },
      { name: 'participantCount', type: 'number' },
      { name: 'selfRole', type: 'string', values: ['superadmin', 'admin', 'member', 'not_participant'] },
    ],
    sample: { chatId: '120363000000000001@g.us', changedFields: ['subject'], subject: 'Shop team', participantCount: 12, selfRole: 'admin' },
  },
  {
    name: 'group.invite_revoked', version: 1, sources: ['baileys'],
    description: 'A group invite link was revoked and rotated; the previous link no longer admits anyone. Carries the new invite generation, never the code.',
    fields: [
      chat,
      { name: 'inviteGeneration', type: 'number', required: true },
      { name: 'actor', type: 'string', required: true, values: ['owner', 'external'] },
    ],
    sample: { chatId: '120363000000000001@g.us', inviteGeneration: 2, actor: 'owner' },
  },
  {
    name: 'group.created', version: 1, sources: ['baileys'],
    description: 'A WhatsApp group was created through the group-admin surface. Carries the subject and roster size, never the invite code.',
    fields: [
      chat,
      { name: 'subject', type: 'string' },
      { name: 'participantCount', type: 'number' },
      { name: 'actor', type: 'string', required: true, values: ['owner', 'external'] },
    ],
    sample: { chatId: '120363000000000002@g.us', subject: 'New customers', participantCount: 3, actor: 'owner' },
  },
  {
    name: 'group.participant_added', version: 1, sources: ['baileys'],
    description: 'Participants were added to a group through the group-admin surface. Counts only — roster JIDs are never event data.',
    fields: [
      chat,
      { name: 'requested', type: 'number', required: true },
      { name: 'succeeded', type: 'number', required: true },
      { name: 'failed', type: 'number', required: true },
      { name: 'actor', type: 'string', required: true, values: ['owner', 'external'] },
    ],
    sample: { chatId: '120363000000000001@g.us', requested: 2, succeeded: 1, failed: 1, actor: 'owner' },
  },
  {
    name: 'group.participant_removed', version: 1, sources: ['baileys'],
    description: 'Participants were removed from a group through the group-admin surface. Counts only — roster JIDs are never event data.',
    fields: [
      chat,
      { name: 'requested', type: 'number', required: true },
      { name: 'succeeded', type: 'number', required: true },
      { name: 'failed', type: 'number', required: true },
      { name: 'actor', type: 'string', required: true, values: ['owner', 'external'] },
    ],
    sample: { chatId: '120363000000000001@g.us', requested: 1, succeeded: 1, failed: 0, actor: 'owner' },
  },
  {
    name: 'group.participant_promoted', version: 1, sources: ['baileys'],
    description: 'Participants were promoted to group admin through the group-admin surface. Counts only — roster JIDs are never event data.',
    fields: [
      chat,
      { name: 'requested', type: 'number', required: true },
      { name: 'succeeded', type: 'number', required: true },
      { name: 'failed', type: 'number', required: true },
      { name: 'actor', type: 'string', required: true, values: ['owner', 'external'] },
    ],
    sample: { chatId: '120363000000000001@g.us', requested: 1, succeeded: 1, failed: 0, actor: 'owner' },
  },
  {
    name: 'group.participant_demoted', version: 1, sources: ['baileys'],
    description: 'Participants were demoted from group admin through the group-admin surface. Counts only — roster JIDs are never event data.',
    fields: [
      chat,
      { name: 'requested', type: 'number', required: true },
      { name: 'succeeded', type: 'number', required: true },
      { name: 'failed', type: 'number', required: true },
      { name: 'actor', type: 'string', required: true, values: ['owner', 'external'] },
    ],
    sample: { chatId: '120363000000000001@g.us', requested: 1, succeeded: 1, failed: 0, actor: 'owner' },
  },
  {
    name: 'group.settings_changed', version: 1, sources: ['baileys'],
    description: 'Group subject, description, picture, or settings changed through the group-admin surface. Field names only.',
    fields: [
      chat,
      { name: 'changedFields', type: 'array', required: true },
      { name: 'actor', type: 'string', required: true, values: ['owner', 'external'] },
    ],
    sample: { chatId: '120363000000000001@g.us', changedFields: ['announce'], actor: 'owner' },
  },
  {
    name: 'group.left', version: 1, sources: ['baileys'],
    description: 'This number left a WhatsApp group through the group-admin surface after owner confirmation.',
    fields: [
      chat,
      { name: 'actor', type: 'string', required: true, values: ['owner', 'external'] },
    ],
    sample: { chatId: '120363000000000001@g.us', actor: 'owner' },
  },
  {
    name: 'group.join_request_received', version: 1, sources: ['baileys'],
    description: 'New pending join requests entered a group approval queue (poll or Baileys join-request event). Counts only — requester JIDs are never event data.',
    fields: [
      chat,
      { name: 'newCount', type: 'number', required: true },
      { name: 'pendingCount', type: 'number', required: true },
    ],
    sample: { chatId: '120363000000000001@g.us', newCount: 1, pendingCount: 3 },
  },
  {
    name: 'group.join_request_approved', version: 1, sources: ['baileys'],
    description: 'Pending join requests were approved through the group-admin queue, manually by the owner or by an owner-configured auto-policy (actor policy). Counts only — requester JIDs are never event data.',
    fields: [
      chat,
      { name: 'requested', type: 'number', required: true },
      { name: 'succeeded', type: 'number', required: true },
      { name: 'failed', type: 'number', required: true },
      { name: 'pendingCount', type: 'number' },
      { name: 'actor', type: 'string', required: true, values: ['owner', 'external', 'policy'] },
    ],
    sample: { chatId: '120363000000000001@g.us', requested: 2, succeeded: 2, failed: 0, pendingCount: 1, actor: 'owner' },
  },
  {
    name: 'group.join_request_rejected', version: 1, sources: ['baileys'],
    description: 'Pending join requests were rejected through the group-admin queue, manually by the owner or by an owner-configured auto-policy (actor policy). Counts only — requester JIDs are never event data.',
    fields: [
      chat,
      { name: 'requested', type: 'number', required: true },
      { name: 'succeeded', type: 'number', required: true },
      { name: 'failed', type: 'number', required: true },
      { name: 'pendingCount', type: 'number' },
      { name: 'actor', type: 'string', required: true, values: ['owner', 'external', 'policy'] },
    ],
    sample: { chatId: '120363000000000001@g.us', requested: 1, succeeded: 1, failed: 0, pendingCount: 0, actor: 'owner' },
  },
  {
    name: 'group.join_policy_changed', version: 1, sources: ['baileys'],
    description: 'A group join-request auto-policy was saved by the owner. Changed field names and the new policy revision only — allowlist and denylist JIDs are never event data.',
    fields: [
      chat,
      { name: 'changedFields', type: 'array', required: true },
      { name: 'revision', type: 'number', required: true },
    ],
    sample: { chatId: '120363000000000001@g.us', changedFields: ['enabled', 'allowlist'], revision: 3 },
  },
  {
    name: 'history.coverage_updated', version: 1, sources: ['baileys'],
    description: 'A chat history-coverage watermark changed after a history sync or older-history fetch (#580).',
    fields: [
      chat,
      { name: 'state', type: 'string', required: true, values: ['complete', 'partial', 'unknown'] },
      { name: 'messageCount', type: 'number', required: true },
      { name: 'oldestMessageAt', type: 'number' },
      { name: 'oldestMessageId', type: 'string' },
      { name: 'newestMessageAt', type: 'number' },
      { name: 'source', type: 'string', values: ['live', 'history', 'fetch'] },
      { name: 'backfillStatus', type: 'string', values: ['idle', 'running', 'interrupted', 'complete', 'failed'] },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', state: 'partial', messageCount: 42, oldestMessageAt: 1700000000000, source: 'fetch', backfillStatus: 'idle' },
  },
  {
    name: 'label.created', version: 1, sources: ['baileys', 'crm'],
    description: 'A WhatsApp label appeared (created on the phone, or pushed from a CRM tag) and entered the label/tag sync.',
    fields: [
      { name: 'labelId', type: 'string', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'tagId', type: 'string' },
    ],
    sample: { labelId: '7', name: 'VIP', tagId: 'tag-sample' },
  },
  {
    name: 'label.updated', version: 1, sources: ['baileys', 'crm'],
    description: 'A WhatsApp label was renamed, recolored, deleted, or restored; CRM wins rename conflicts, reported in the sync status.',
    fields: [
      { name: 'labelId', type: 'string', required: true },
      { name: 'name', type: 'string' },
      { name: 'previousName', type: 'string' },
      { name: 'change', type: 'string', required: true, values: ['renamed', 'recolored', 'deleted'] },
      { name: 'tagId', type: 'string' },
    ],
    sample: { labelId: '7', name: 'Gold', previousName: 'VIP', change: 'renamed', tagId: 'tag-sample' },
  },
  {
    name: 'label.association_changed', version: 1, sources: ['baileys', 'crm'],
    description: 'A chat gained or lost a WhatsApp label; the matching CRM tag follows (explicit removals propagate, bulk reconcile only unions).',
    fields: [
      chat,
      { name: 'labelId', type: 'string', required: true },
      { name: 'name', type: 'string' },
      { name: 'change', type: 'string', required: true, values: ['added', 'removed'] },
      { name: 'tagId', type: 'string' },
    ],
    sample: { chatId: '201001234567@s.whatsapp.net', labelId: '7', name: 'VIP', change: 'added', tagId: 'tag-sample' },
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

const SECRET_KEY = /token|secret|passw|authorization|api[-_]?key|qrdataurl|pairingcode|appsecret|credential|invite[-_]?code/i;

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

export * from './event-catalog-message-mappers';
export * from './event-catalog-platform-mappers';
