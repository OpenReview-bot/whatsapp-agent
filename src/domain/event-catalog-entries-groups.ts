import type { CatalogEntry } from './event-catalog';
import { chat } from './event-catalog-fields';

/** #270: Group, history coverage and label events. Part of EVENT_CATALOG, in catalog order. */
export const GROUP_AND_LABEL_EVENTS = [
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
] as const satisfies readonly CatalogEntry[];
