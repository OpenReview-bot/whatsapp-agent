import { decodeImageBase64, decodeStickerBase64 } from '../agent/media-bounds';
import { isRecord } from './sqlite-values';
import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { migrateSendLedgerSchema } from './send-ledger-schema';
import type { RecipientBinding } from '../identity/contact-directory';
import {
  isTeamSendProvenance,
  isTeamTextInput,
  teamApprovalDigest,
} from '../agent/team-coordinator/delivery';
import {
  resolveInteractiveTap,
  validateInteractivePayload,
  type InteractiveSelection,
} from './interactive-message';
import { validateFlowSendPayload } from './meta-flow';
import { validatePollPayload } from './poll-message';
import {
  renderContactSummary,
  renderLiveLocationSummary,
  renderLocationSummary,
  validateContactCardPayload,
  validateLiveLocationUpdate,
  validateLocationPayload,
  type ContactCardPayload,
  type LocationPayload,
} from './location-contact-message';
import { isValidMediaDescriptor } from '../media/media-store';
import { DraftOutcomeStore } from './draft-outcomes';
import {
  type BufferedReceiptStatus,
  type InteractiveReplyInput,
  RECEIPT_RANK,
  STATUS_BROADCAST_JID,
  type SendIntent,
  SendIntentConflictError,
  type SendIntentInput,
  type SendIntentState,
  isInteractiveFallback,
  isPacingRecord,
  isRecipientBinding,
  isSendActionKind,
  isTemplate,
  isTemplateEligibility,
  isValidImageMediaUrl,
  isValidReaction,
  isValidStatusPayload,
  mediaPayloadInvalid,
  payloadHash,
  readNumber,
  readRow,
  readState,
  readText,
  validateTemplateIntent,
} from './send-ledger-types';

/** #464: an image intent carries one public https URL; the bytes are fetched under the SSRF guard at dispatch. */

/** The send ledger's database, events, intent rows, interactive replies, share drafts, inserts and receipt buffer. */
export class SendLedgerCore {
  protected readonly draftOutcomes: DraftOutcomeStore;

  constructor(protected readonly db: Database) {
    this.draftOutcomes = new DraftOutcomeStore(db);
    migrateSendLedgerSchema(db);
  }

  protected atomic<T>(work: () => T, mode: 'immediate' | 'deferred' = 'immediate'): T {
    // The installed Bun declarations type both transaction variants as void.
    let result: { value: T } | undefined;
    this.db.transaction(() => { result = { value: work() }; })[mode]();
    if (!result) throw new Error('SQLite transaction callback did not run');
    return result.value;
  }

  protected event(id: string, from: SendIntentState | undefined, to: SendIntentState, reason: string, at: number) {
    this.db.prepare(`
      INSERT INTO send_intent_events (id, intent_id, from_state, to_state, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), id, from ?? null, to, reason, at);
  }

  protected rowToIntent(value: unknown): SendIntent {
    const row = readRow(value);
    const { source_kind: sourceKind, action_kind: actionKind } = row;
    if (sourceKind !== 'ui' && sourceKind !== 'mcp' && sourceKind !== 'autopilot' && sourceKind !== 'draft' && sourceKind !== 'team') {
      throw new Error('Invalid send intent source kind');
    }
    if (!isSendActionKind(actionKind)) throw new Error('Invalid send intent action kind');
    const data: unknown = JSON.parse(readText(row, 'payload_json'));
    if (!isRecord(data)) throw new Error('Invalid send intent payload');
    const { text, stickerBase64, mediaUrl, media, replyToMessageId, simulatedDelayMs, recipientBinding, template, templateEligibility, team, answeredIngress, interactive, flow, interactiveFallback, transportAccountId, promptHash, promptVersionIds, pacing, afterIntentId, sendClass, status, poll, imageBase64, location, contact, live, transactional } = data;
    // #459: the prompt stamp is audit metadata; a malformed one invalidates the payload
    // rather than silently dropping the audit trail.
    const promptStampInvalid =
      (promptHash !== undefined && (typeof promptHash !== 'string' || !/^[0-9a-f]{64}$/.test(promptHash))) ||
      (promptVersionIds !== undefined && (!Array.isArray(promptVersionIds) || promptVersionIds.length > 8 ||
        !promptVersionIds.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 128)));
    // #452: a retention-emptied terminal intent keeps its row, hash and state
    // but loses text/sticker/template content. The marker is the only thing
    // that relaxes payload validation, and only in the emptying direction:
    // a redacted sticker must have no bytes, a redacted reaction empty text.
    // An erased payload ({"erased":true}) has no text at all and still fails.
    const payloadRedactedAt = typeof data.retentionEmptiedAt === 'number' && Number.isFinite(data.retentionEmptiedAt)
      ? data.retentionEmptiedAt
      : undefined;
    const validatedInteractive = actionKind === 'interactive' && payloadRedactedAt === undefined
      ? validateInteractivePayload(interactive) : undefined;
    const invalidInteractive = actionKind === 'interactive'
      ? (sourceKind !== 'ui' || (payloadRedactedAt === undefined
        ? !validatedInteractive?.ok || validatedInteractive.value.body !== text || !isRecipientBinding(recipientBinding) ||
          typeof transportAccountId !== 'string' || !/^\d{5,20}$/.test(transportAccountId)
        : interactive !== undefined || transportAccountId !== undefined))
      : interactive !== undefined || (actionKind !== 'flow' && transportAccountId !== undefined);
    const validatedFlow = actionKind === 'flow' && payloadRedactedAt === undefined
      ? validateFlowSendPayload(flow) : undefined;
    const invalidFlow = actionKind === 'flow'
      ? (sourceKind !== 'ui' || (payloadRedactedAt === undefined
        ? !validatedFlow?.ok || validatedFlow.value.body !== text || !isRecipientBinding(recipientBinding) ||
          typeof transportAccountId !== 'string' || !/^\d{5,20}$/.test(transportAccountId)
        : flow !== undefined || transportAccountId !== undefined))
      : flow !== undefined;
    const validatedPoll = actionKind === 'poll' && payloadRedactedAt === undefined
      ? validatePollPayload(poll) : undefined;
    const invalidPoll = actionKind === 'poll'
      ? (sourceKind === 'team' || (payloadRedactedAt === undefined
        ? !validatedPoll?.ok || validatedPoll.value.question !== text
        : poll !== undefined))
      : poll !== undefined;
    const validatedLocation = actionKind === 'location' && payloadRedactedAt === undefined
      ? validateLocationPayload(location) : undefined;
    const invalidLocation = actionKind === 'location'
      ? (sourceKind === 'team' || (payloadRedactedAt === undefined
        ? !validatedLocation?.ok || renderLocationSummary(validatedLocation.value) !== text
        : location !== undefined))
      : location !== undefined;
    const validatedContact = actionKind === 'contact' && payloadRedactedAt === undefined
      ? validateContactCardPayload(contact) : undefined;
    const invalidContact = actionKind === 'contact'
      ? (sourceKind === 'team' || (payloadRedactedAt === undefined
        ? !validatedContact?.ok || renderContactSummary(validatedContact.value) !== text
        : contact !== undefined))
      : contact !== undefined;
    const validatedLive = actionKind === 'live-location' && payloadRedactedAt === undefined
      ? validateLiveLocationUpdate(live) : undefined;
    const invalidLive = actionKind === 'live-location'
      ? (sourceKind === 'team' || sourceKind === 'autopilot' || sourceKind === 'draft' || (payloadRedactedAt === undefined
        ? !validatedLive?.ok || renderLiveLocationSummary(validatedLive.value) !== text
        : live !== undefined))
      : live !== undefined;
    const stickerInvalid = actionKind === 'sticker'
      ? sourceKind !== 'ui' || (payloadRedactedAt === undefined ? !decodeStickerBase64(stickerBase64) : stickerBase64 !== undefined)
      : stickerBase64 !== undefined;
    const reactionInvalid = actionKind === 'reaction' && payloadRedactedAt === undefined
      && (typeof text !== 'string' || !isValidReaction(text, typeof replyToMessageId === 'string' ? replyToMessageId : undefined));
    // #499: a status intent addresses status@broadcast only, carries a valid
    // status payload, and never a recipient binding (the audience resolves
    // fresh at dispatch; there is no single recipient to bind).
    const chatIdValue = row.chat_id;
    const statusInvalid = actionKind === 'status'
      ? chatIdValue !== STATUS_BROADCAST_JID || recipientBinding !== undefined ||
        (payloadRedactedAt === undefined
          ? !isValidStatusPayload(status) ||
            (status.kind === 'text' && (typeof text !== 'string' || !text.trim()))
          : status !== undefined)
      : status !== undefined;
    if (typeof text !== 'string' ||
        (stickerBase64 !== undefined && typeof stickerBase64 !== 'string') ||
        mediaPayloadInvalid(actionKind, media, payloadRedactedAt !== undefined) ||
        stickerInvalid || invalidInteractive || invalidFlow || invalidPoll || invalidLocation || invalidContact || invalidLive ||
        reactionInvalid || statusInvalid ||
        (actionKind === 'image'
          ? (payloadRedactedAt === undefined
            ? !((isValidImageMediaUrl(mediaUrl) && imageBase64 === undefined) || (mediaUrl === undefined && decodeImageBase64(imageBase64) !== null))
            : mediaUrl !== undefined || imageBase64 !== undefined)
          : mediaUrl !== undefined || imageBase64 !== undefined) ||
        (answeredIngress !== undefined && (sourceKind !== 'autopilot' ||
          (actionKind !== 'text' && actionKind !== 'voice' && actionKind !== 'image' && actionKind !== 'interactive') ||
          typeof answeredIngress !== 'number' || !Number.isSafeInteger(answeredIngress) || answeredIngress < 1)) ||
        (pacing !== undefined && (sourceKind !== 'autopilot' || !isPacingRecord(pacing))) ||
        (afterIntentId !== undefined && (sourceKind !== 'autopilot' ||
          typeof afterIntentId !== 'string' || afterIntentId.length === 0 || afterIntentId.length > 120)) ||
        (transactional !== undefined && (transactional !== true || sourceKind !== 'autopilot' || actionKind !== 'text')) ||
        (replyToMessageId !== undefined && typeof replyToMessageId !== 'string') ||
        (simulatedDelayMs !== undefined && typeof simulatedDelayMs !== 'number') ||
        (recipientBinding !== undefined && !isRecipientBinding(recipientBinding)) ||
        (interactiveFallback !== undefined && (actionKind !== 'text' || !isInteractiveFallback(interactiveFallback))) ||
        promptStampInvalid ||
        (sendClass !== undefined && sendClass !== 'reply' && sendClass !== 'initiated') ||
        (template !== undefined && !isTemplate(template)) ||
        (templateEligibility !== undefined && !isTemplateEligibility(templateEligibility)) ||
        (sourceKind === 'team' ? !isTeamSendProvenance(team) : team !== undefined)) {
      throw new Error('Invalid send intent payload');
    }
    const intent: SendIntent = {
      id: readText(row, 'id'),
      sourceKind,
      sourceId: readText(row, 'source_id'),
      sourceRevision: readNumber(row, 'source_revision'),
      parentIntentId: row.parent_intent_id === null ? undefined : readText(row, 'parent_intent_id'),
      batchId: row.batch_id === null ? undefined : readText(row, 'batch_id'),
      batchOrdinal: row.batch_ordinal === null ? undefined : readNumber(row, 'batch_ordinal'),
      actionKind,
      chatId: readText(row, 'chat_id'),
      text, stickerBase64, mediaUrl: typeof mediaUrl === 'string' ? mediaUrl : undefined,
      imageBase64: typeof imageBase64 === 'string' ? imageBase64 : undefined,
      ...(isValidMediaDescriptor(media) ? { media } : {}),
      replyToMessageId, simulatedDelayMs, recipientBinding, template, templateEligibility,
      ...(validatedInteractive?.ok && typeof transportAccountId === 'string'
        ? { interactive: validatedInteractive.value, transportAccountId } : {}),
      ...(validatedFlow?.ok && typeof transportAccountId === 'string'
        ? { flow: validatedFlow.value, transportAccountId } : {}),
      ...(validatedPoll?.ok ? { poll: validatedPoll.value } : {}),
      ...(validatedLocation?.ok ? { location: validatedLocation.value } : {}),
      ...(validatedContact?.ok ? { contact: validatedContact.value } : {}),
      ...(validatedLive?.ok ? { live: validatedLive.value } : {}),
      ...(isInteractiveFallback(interactiveFallback) ? { interactiveFallback } : {}),
      ...(sendClass === 'reply' || sendClass === 'initiated' ? { sendClass } : {}),
      ...(isValidStatusPayload(status) ? { status } : {}),
      ...(typeof answeredIngress === 'number' ? { answeredIngress } : {}),
      ...(isPacingRecord(pacing) ? { pacing } : {}),
      ...(typeof afterIntentId === 'string' ? { afterIntentId } : {}),
      ...(transactional === true ? { transactional } : {}),
      ...(isTeamSendProvenance(team) ? { team } : {}),
      ...(typeof promptHash === 'string' ? { promptHash } : {}),
      ...(Array.isArray(promptVersionIds) ? { promptVersionIds: promptVersionIds.filter((id): id is string => typeof id === 'string') } : {}),
      policyRevision: readNumber(row, 'policy_revision'),
      expiresAt: row.expires_at === null ? undefined : readNumber(row, 'expires_at'),
      payloadHash: readText(row, 'payload_hash'),
      state: readState(row.state),
      nativeMessageId: row.native_message_id === null ? undefined : readText(row, 'native_message_id'),
      attemptCount: readNumber(row, 'attempt_count'),
      nextAttemptAt: readNumber(row, 'next_attempt_at'),
      leaseExpiresAt: row.lease_expires_at === null ? undefined : readNumber(row, 'lease_expires_at'),
      createdAt: readNumber(row, 'created_at'),
      updatedAt: readNumber(row, 'updated_at'),
      ...(payloadRedactedAt === undefined ? {} : { payloadRedactedAt })
    };
    if (sourceKind === 'team' && (!isTeamTextInput(intent) || teamApprovalDigest(intent) !== intent.payloadHash)) {
      throw new Error('Invalid persisted team intent');
    }
    return intent;
  }

  getIntent(id: string): SendIntent | undefined {
    const row = this.db.prepare('SELECT * FROM send_intents WHERE id = ? LIMIT 1').get(id);
    return row ? this.rowToIntent(row) : undefined;
  }

  /**
   * Consume only a currently bound, accepted native prompt. Caller supplies the
   * current verified recipient from signed ingress, never a user-provided binding.
   */
  consumeInteractiveReply(
    input: InteractiveReplyInput,
    record?: (selection: InteractiveSelection) => void,
    /**
     * #492: observes the resolved selection once a prompt candidate was
     * found — matched (after the claim + record persist) or rejected with
     * its resolver status (stale/expired/unknown). Binding mismatches and
     * malformed inputs never reach it.
     */
    onSelection?: (selection: InteractiveSelection) => void,
  ): InteractiveSelection | undefined {
    const { recipient, nativePromptId, transportAccountId, providerTimestamp, receivedAt, tap } = input;
    if (!nativePromptId || !/^\d{5,20}$/.test(transportAccountId) ||
        !Number.isSafeInteger(providerTimestamp) || !Number.isSafeInteger(receivedAt) ||
        providerTimestamp <= 0 || providerTimestamp > receivedAt) return undefined;
    return this.atomic(() => {
      const candidates = this.db.prepare(`
        SELECT i.*, (SELECT MIN(a.finished_at) FROM send_attempts a WHERE a.intent_id=i.id
          AND a.outcome='accepted' AND a.network_started_at IS NOT NULL
          AND a.finished_at >= a.network_started_at) AS accepted_at
        FROM send_intents i
        WHERE i.chat_id=? AND i.action_kind='interactive'
          AND i.state IN ('accepted', 'delivered', 'read')
          AND json_extract(i.payload_json,'$.transportAccountId')=?
          AND json_extract(i.payload_json,'$.recipientBinding.brandId')=?
          AND i.native_message_id=?
        LIMIT 2
      `).all(recipient.jid, transportAccountId, recipient.brandId, nativePromptId).map(readRow);
      const row = candidates[0];
      if (!row || candidates.length !== 1) return undefined;
      if (row.interactive_consumed_at !== null) {
        // The prompt already produced its one deterministic intent.
        onSelection?.({
          status: 'stale_prompt', tapKind: tap.tapKind, selectedId: tap.selectedId,
          selectedTitle: tap.selectedTitle, promptMessageId: nativePromptId,
          promptIntentId: readText(row, 'id'),
        });
        return undefined;
      }
      const intent = this.rowToIntent(row);
      const bound = intent.recipientBinding;
      const acceptedAt = row.accepted_at;
      if (!bound || !intent.interactive || bound.jid !== recipient.jid || bound.aliasId !== recipient.aliasId ||
          bound.contactId !== recipient.contactId || bound.rawContactId !== recipient.rawContactId ||
          bound.identityVersion !== recipient.identityVersion || typeof acceptedAt !== 'number' ||
          providerTimestamp < Math.floor(acceptedAt / 1000) * 1000) return undefined;
      const newer = this.db.prepare(`
        SELECT 1 FROM send_intents i JOIN send_attempts a ON a.intent_id=i.id
        WHERE i.chat_id=? AND i.id<>? AND i.action_kind='interactive'
          AND i.state IN ('accepted','delivered','read') AND i.native_message_id IS NOT NULL
          AND json_extract(i.payload_json,'$.transportAccountId')=?
          AND json_extract(i.payload_json,'$.recipientBinding.brandId')=?
          AND a.outcome='accepted' AND a.network_started_at IS NOT NULL AND a.finished_at >= ?
        LIMIT 1
      `).get(recipient.jid, intent.id, transportAccountId, recipient.brandId, acceptedAt);
      if (newer) {
        onSelection?.({
          status: 'stale_prompt', tapKind: tap.tapKind, selectedId: tap.selectedId,
          selectedTitle: tap.selectedTitle, promptMessageId: nativePromptId,
          promptIntentId: intent.id,
        });
        return undefined;
      }
      const selection = resolveInteractiveTap({
        tap, prompt: { intentId: intent.id, nativeMessageId: nativePromptId, payload: intent.interactive,
          sentAtMs: acceptedAt, isLatest: true }, contextMessageId: nativePromptId, nowMs: receivedAt
      });
      if (selection.status !== 'matched') {
        onSelection?.(selection);
        return undefined;
      }
      const claim = this.db.prepare('UPDATE send_intents SET interactive_consumed_at=? WHERE id=? AND interactive_consumed_at IS NULL')
        .run(receivedAt, intent.id);
      if (claim.changes !== 1) return undefined;
      record?.(selection);
      onSelection?.(selection);
      return selection;
    });
  }

  /**
   * #622: recent moderator/operator share sends for the settings audit. The
   * configured source id rides in the intent source id (`…:share:<id>…`);
   * rows carry metadata only, never coordinates or card fields.
   */
  listShareSends(limit = 50): Array<{
    intentId: string; kind: 'location' | 'contact'; sourceId: string;
    chatId: string; state: string; createdAt: number;
  }> {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const rows = this.db.prepare(`
      SELECT id, action_kind, source_id, chat_id, state, created_at FROM send_intents
      WHERE action_kind IN ('location', 'contact') AND source_id LIKE '%:share:%'
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(bounded).map(readRow);
    return rows.map((row) => {
      const sourceId = readText(row, 'source_id');
      const marker = sourceId.indexOf(':share:');
      const tail = marker === -1 ? '' : sourceId.slice(marker + ':share:'.length);
      return {
        intentId: readText(row, 'id'),
        kind: row.action_kind === 'contact' ? 'contact' as const : 'location' as const,
        sourceId: tail.split(':')[0] ?? '',
        chatId: readText(row, 'chat_id'),
        state: readText(row, 'state'),
        createdAt: readNumber(row, 'created_at'),
      };
    });
  }

  /**
   * #622: atomically claims a pending share draft and creates its location/
   * contact intent (source id = draft id) plus the accompanying text intent
   * when the owner kept one. Mirrors approveDraft's claim semantics.
   */
  approveShareDraft(
    draftId: string,
    share: {
      actionKind: 'location' | 'contact';
      location?: LocationPayload;
      contact?: ContactCardPayload;
      summaryText: string;
      accompanyingText?: string;
    },
    policyRevision: number, now = Date.now(), recipientBinding?: RecipientBinding,
  ): { created: boolean; intent?: SendIntent; intents?: SendIntent[] } {
    return this.atomic(() => {
      const result = this.db.prepare('SELECT id, chat_id, incoming_message_id, status, expires_at FROM drafts WHERE id=?').get(draftId);
      if (result === null) return { created: false };
      const row = readRow(result);
      const expiresAt = row.expires_at;
      if (readText(row, 'status') === 'pending' && typeof expiresAt === 'number' && expiresAt <= now) {
        this.db.prepare(`UPDATE drafts SET status='expired' WHERE id=? AND status='pending'`).run(draftId);
        return { created: false };
      }
      const identity: SendIntentInput = {
        sourceKind: 'draft', sourceId: draftId, sourceRevision: 1,
        actionKind: share.actionKind, chatId: readText(row, 'chat_id'),
        text: share.summaryText, replyToMessageId: readText(row, 'incoming_message_id'), policyRevision,
        recipientBinding,
        ...(share.location ? { location: share.location } : {}),
        ...(share.contact ? { contact: share.contact } : {}),
      };
      if (readText(row, 'status') !== 'pending') {
        return { created: false, intent: this.getBySource(identity) };
      }
      const updated = this.db.prepare(`
        UPDATE drafts SET status='approved' WHERE id=? AND status='pending'
      `).run(draftId);
      if (updated.changes !== 1) return { created: false, intent: this.getBySource(identity) };
      const accompanying = share.accompanyingText?.trim();
      if (!accompanying) {
        const intent = this.insertIntent(identity, now);
        return { created: true, intent, intents: [intent] };
      }
      const batchId = randomUUID();
      const shareIntent = this.insertIntent(identity, now, { batchId, batchOrdinal: 0 });
      const textIntent = this.insertIntent({
        sourceKind: 'draft', sourceId: `${draftId}:share-text`, sourceRevision: 1,
        actionKind: 'text', chatId: identity.chatId, text: accompanying, policyRevision, recipientBinding,
      }, now, { batchId, batchOrdinal: 1 });
      return { created: true, intent: shareIntent, intents: [shareIntent, textIntent] };
    });
  }

  getBySource(input: Pick<SendIntentInput, 'sourceKind' | 'sourceId' | 'sourceRevision' | 'actionKind'>): SendIntent | undefined {
    const row = this.db.prepare(`
      SELECT * FROM send_intents WHERE source_kind=? AND source_id=? AND source_revision=? AND action_kind=? LIMIT 1
    `).get(input.sourceKind, input.sourceId, input.sourceRevision, input.actionKind);
    return row ? this.rowToIntent(row) : undefined;
  }

  protected insertIntent(input: SendIntentInput, now: number, batch?: { batchId: string; batchOrdinal: number }): SendIntent {
    const existing = this.getBySource(input);
    if (existing) {
      if (existing.payloadHash !== payloadHash(input)) throw new SendIntentConflictError();
      return existing;
    }
    const validJid = /^[0-9A-Za-z._:-]+@(s\.whatsapp\.net|g\.us|lid)$/.test(input.chatId)
      || input.chatId === STATUS_BROADCAST_JID;
    // Captions may be empty (image, document, media-backed voice, media status posts);
    // every other kind needs its text.
    const textOptional = input.actionKind === 'template' || input.actionKind === 'image' ||
      input.actionKind === 'document' || (input.actionKind === 'voice' && input.media !== undefined) ||
      (input.actionKind === 'status' && input.status?.kind !== 'text');
    if (!input.sourceId.trim() || (!textOptional && !input.text.trim()) || !validJid) {
      throw new Error('Invalid send intent identity, recipient, or text');
    }
    if (mediaPayloadInvalid(input.actionKind, input.media, false)) {
      throw new Error('Invalid media intent payload');
    }
    if (input.actionKind === 'status'
      ? input.chatId !== STATUS_BROADCAST_JID || !isValidStatusPayload(input.status) || input.recipientBinding !== undefined
      : input.status !== undefined || input.chatId === STATUS_BROADCAST_JID) {
      throw new Error('Invalid status intent payload');
    }
    if (!isSendActionKind(input.actionKind)) throw new Error('Unsupported send action');
    if (input.actionKind === 'reaction' && !isValidReaction(input.text, input.replyToMessageId)) {
      throw new Error('Invalid reaction intent payload');
    }
    if (input.actionKind === 'sticker' ? (input.sourceKind !== 'ui' || !decodeStickerBase64(input.stickerBase64)) : input.stickerBase64 !== undefined) {
      throw new Error('Invalid sticker intent payload');
    }
    if (input.actionKind === 'image'
      ? !((isValidImageMediaUrl(input.mediaUrl) && input.imageBase64 === undefined)
        || (input.mediaUrl === undefined && decodeImageBase64(input.imageBase64) !== null))
      : input.mediaUrl !== undefined || input.imageBase64 !== undefined) {
      throw new Error('Invalid image intent payload');
    }
    if (input.recipientBinding && (input.recipientBinding.jid !== input.chatId ||
        !input.recipientBinding.brandId || !input.recipientBinding.contactId ||
        !input.recipientBinding.aliasId || !Number.isSafeInteger(input.recipientBinding.identityVersion) ||
        input.recipientBinding.identityVersion < 1)) throw new Error('Invalid recipient binding');
    if (input.actionKind === 'template') {
      validateTemplateIntent(input, now);
    } else if (input.template || input.templateEligibility) {
      throw new Error('Template data requires a template intent');
    }
    const interactiveResult = input.actionKind === 'interactive' ? validateInteractivePayload(input.interactive) : undefined;
    if (input.actionKind === 'interactive') {
      if (input.sourceKind !== 'ui' || !input.recipientBinding || !/^\d{5,20}@s\.whatsapp\.net$/.test(input.chatId) ||
          !interactiveResult?.ok || interactiveResult.value.body !== input.text ||
          typeof input.transportAccountId !== 'string' || !/^\d{5,20}$/.test(input.transportAccountId)) {
        throw new Error('Interactive prompt requires a verified direct recipient, provider account and validated UI payload');
      }
    } else if (input.interactive !== undefined || (input.actionKind !== 'flow' && input.transportAccountId !== undefined)) {
      throw new Error('Interactive data requires an interactive intent');
    }
    const flowResult = input.actionKind === 'flow' ? validateFlowSendPayload(input.flow) : undefined;
    if (input.actionKind === 'flow') {
      if (input.sourceKind !== 'ui' || !input.recipientBinding || !/^\d{5,20}@s\.whatsapp\.net$/.test(input.chatId) ||
          !flowResult?.ok || flowResult.value.body !== input.text ||
          typeof input.transportAccountId !== 'string' || !/^\d{5,20}$/.test(input.transportAccountId)) {
        throw new Error('Flow prompt requires a verified direct recipient, provider account and validated UI payload');
      }
    } else if (input.flow !== undefined) {
      throw new Error('Flow data requires a flow intent');
    }
    const pollResult = input.actionKind === 'poll' ? validatePollPayload(input.poll) : undefined;
    if (input.actionKind === 'poll') {
      if (input.sourceKind === 'team' || !pollResult?.ok || pollResult.value.question !== input.text ||
          !/^\d{5,20}@s\.whatsapp\.net$/.test(input.chatId) && !/^[0-9A-Za-z._:-]+@g\.us$/.test(input.chatId)) {
        throw new Error('Poll requires a validated payload and a direct or group chat');
      }
    } else if (input.poll !== undefined) {
      throw new Error('Poll data requires a poll intent');
    }
    const locationResult = input.actionKind === 'location' ? validateLocationPayload(input.location) : undefined;
    if (input.actionKind === 'location') {
      if (input.sourceKind === 'team' || !locationResult?.ok ||
          renderLocationSummary(locationResult.value) !== input.text) {
        throw new Error('Location intent requires a validated location payload and its summary text');
      }
    } else if (input.location !== undefined) {
      throw new Error('Location data requires a location intent');
    }
    const contactResult = input.actionKind === 'contact' ? validateContactCardPayload(input.contact) : undefined;
    if (input.actionKind === 'contact') {
      if (input.sourceKind === 'team' || !contactResult?.ok ||
          renderContactSummary(contactResult.value) !== input.text) {
        throw new Error('Contact intent requires a validated contact card and its summary text');
      }
    } else if (input.contact !== undefined) {
      throw new Error('Contact data requires a contact intent');
    }
    const liveResult = input.actionKind === 'live-location' ? validateLiveLocationUpdate(input.live) : undefined;
    if (input.actionKind === 'live-location') {
      // A live share broadcasts the owner's own position: only an owner
      // surface (dashboard UI, MCP) may start one — never autopilot,
      // a draft approval, or a team send.
      if (input.sourceKind !== 'ui' && input.sourceKind !== 'mcp') {
        throw new Error('Live-location sends are owner-initiated only');
      }
      if (!liveResult?.ok || renderLiveLocationSummary(liveResult.value) !== input.text) {
        throw new Error('Live-location intent requires a validated live update and its summary text');
      }
    } else if (input.live !== undefined) {
      throw new Error('Live-location data requires a live-location intent');
    }
    if (input.interactiveFallback !== undefined &&
        (input.actionKind !== 'text' || !isInteractiveFallback(input.interactiveFallback))) {
      throw new Error('Interactive fallback marker requires a text intent with a valid prompt shape');
    }
    if (input.notBeforeAt !== undefined &&
        (input.sourceKind !== 'autopilot' || !Number.isSafeInteger(input.notBeforeAt) || input.notBeforeAt < 0)) {
      throw new Error('A durable not-before instant requires an autopilot intent');
    }
    if (input.pacing !== undefined && (input.sourceKind !== 'autopilot' || !isPacingRecord(input.pacing))) {
      throw new Error('A pacing record requires an autopilot intent with a valid timeline');
    }
    if (input.afterIntentId !== undefined &&
        (input.sourceKind !== 'autopilot' || !input.afterIntentId.trim() || input.afterIntentId.length > 120)) {
      throw new Error('A chained intent requires an autopilot intent and a predecessor id');
    }
    if (input.sendClass !== undefined && input.sendClass !== 'reply' && input.sendClass !== 'initiated') {
      throw new Error('Invalid outbound send class');
    }
    if (input.transactional && (input.sourceKind !== 'autopilot' || input.actionKind !== 'text')) {
      throw new Error('Transactional marker requires an autopilot text intent');
    }
    if (!Number.isSafeInteger(input.sourceRevision) || !Number.isSafeInteger(input.policyRevision)) {
      throw new Error('Invalid send intent revision');
    }
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO send_intents (
        id, source_kind, source_id, source_revision, parent_intent_id, action_kind, chat_id,
        payload_hash, payload_json, policy_revision, state, next_attempt_at,
        created_at, updated_at, expires_at, batch_id, batch_ordinal
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)
    `).run(
      id, input.sourceKind, input.sourceId, input.sourceRevision, input.parentIntentId ?? null, input.actionKind,
      input.chatId, payloadHash(input),
      JSON.stringify({
        text: input.text, stickerBase64: input.stickerBase64, mediaUrl: input.mediaUrl, imageBase64: input.imageBase64, media: input.media, replyToMessageId: input.replyToMessageId,
        simulatedDelayMs: input.simulatedDelayMs,
        answeredIngress: input.answeredIngress,
        ...(input.pacing ? { pacing: input.pacing } : {}),
        ...(input.afterIntentId ? { afterIntentId: input.afterIntentId } : {}),
        ...(input.transactional ? { transactional: true } : {}),
        recipientBinding: input.recipientBinding,
        ...(interactiveResult?.ok ? { interactive: interactiveResult.value, transportAccountId: input.transportAccountId } : {}),
        ...(flowResult?.ok ? { flow: flowResult.value, transportAccountId: input.transportAccountId } : {}),
        ...(input.actionKind === 'status' ? { status: input.status } : {}),
        ...(pollResult?.ok ? { poll: pollResult.value } : {}),
        ...(locationResult?.ok ? { location: locationResult.value } : {}),
        ...(contactResult?.ok ? { contact: contactResult.value } : {}),
        ...(liveResult?.ok ? { live: liveResult.value } : {}),
        ...(input.interactiveFallback ? { interactiveFallback: input.interactiveFallback } : {}),
        ...(input.promptHash ? { promptHash: input.promptHash } : {}),
        ...(input.promptVersionIds ? { promptVersionIds: input.promptVersionIds } : {}),
        ...(input.sendClass ? { sendClass: input.sendClass } : {}),
        template: input.template,
        templateEligibility: input.templateEligibility,
        team: input.team
      }),
      input.policyRevision, input.notBeforeAt ?? 0, now, now, input.expiresAt ?? null, batch?.batchId ?? null, batch?.batchOrdinal ?? null
    );
    this.event(id, undefined, 'queued', 'intent_created', now);
    const created = this.getIntent(id);
    if (!created) throw new Error(`Failed to load created send intent ${id}`);
    return created;
  }

  /** #210: a receipt with no matching intent yet; the first copy of each status is kept. */
  protected bufferReceipt(chatId: string, nativeMessageId: string, status: BufferedReceiptStatus, now: number): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO send_receipt_buffer (chat_id, native_message_id, status, received_at)
      VALUES (?, ?, ?, ?)
    `).run(chatId, nativeMessageId, status, now);
  }

  /**
   * #210: apply receipts that arrived before acceptance. Read outranks a provider failure (a read
   * message reached the customer), a failure outranks delivered, and nothing ever re-queues a send.
   * Runs inside the caller's transaction.
   */
  protected applyBufferedReceipts(intentId: string, now: number): void {
    const intent = this.getIntent(intentId);
    if (!intent?.nativeMessageId) return;
    const rows = this.db.prepare(`
      SELECT status FROM send_receipt_buffer WHERE chat_id=? AND native_message_id=?
    `).all(intent.chatId, intent.nativeMessageId);
    if (rows.length === 0) return;
    const statuses = new Set(rows.map((row) => readText(readRow(row), 'status')));
    this.db.prepare('DELETE FROM send_receipt_buffer WHERE chat_id=? AND native_message_id=?')
      .run(intent.chatId, intent.nativeMessageId);
    const target: SendIntentState | undefined = statuses.has('read') ? 'read'
      : statuses.has('failed') ? 'failed'
      : statuses.has('delivered') ? 'delivered'
      : undefined;
    if (!target) return;
    const beforeRank = RECEIPT_RANK[intent.state];
    if (beforeRank === undefined) return;
    if (target !== 'failed' && (RECEIPT_RANK[target] ?? -1) <= beforeRank) return;
    if (target === 'failed' && intent.state === 'read') return;
    this.db.prepare('UPDATE send_intents SET state=?, updated_at=? WHERE id=?').run(target, now, intent.id);
    this.event(intent.id, intent.state, target, target === 'failed' ? 'provider_delivery_failed_buffered' : 'whatsapp_receipt_buffered', now);
  }
}
