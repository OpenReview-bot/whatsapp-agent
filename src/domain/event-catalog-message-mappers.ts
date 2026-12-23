import type { CatalogEmission } from './event-catalog';
import type { HistoryCoverage, MessageIngestProvenance } from './types';

/**
 * Catalog mappers for messages and their lifecycle: sends, reactions, Baileys pairing and receipts,
 * dossier re-extraction, edits and deletes, media, history coverage, interactive prompts,
 * location and contact cards, live shares and taps.
 * Split out of event-catalog.ts for #270, which re-exports every mapper here.
 */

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
// --- Dossier re-extraction mappers (#625) ------------------------------------

/** A retraction emits ids and the reason only — never the retracted fact text. */
export function mapDossierFactRetracted(input: {
  chatId: string; recordId: string; kind: 'fact' | 'commitment';
  reason: 'source_edited' | 'source_deleted' | 'support_vanished' | 'operator';
  sourceMessageId?: string;
}): CatalogEmission {
  return {
    event: 'dossier.fact_retracted',
    data: {
      chatId: input.chatId, recordId: input.recordId, kind: input.kind, reason: input.reason,
      ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
    },
  };
}

/** A re-extraction resolution emits counts only; fact texts stay in the dossier. */
export function mapDossierFactReextracted(input: {
  chatId: string; reactivated: number; retracted: number; added: number; triggerMessageId?: string;
}): CatalogEmission {
  return {
    event: 'dossier.fact_reextracted',
    data: {
      chatId: input.chatId, reactivated: input.reactivated,
      retracted: input.retracted, added: input.added,
      ...(input.triggerMessageId ? { triggerMessageId: input.triggerMessageId } : {}),
    },
  };
}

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

/** #624: a delivered agent reply's answered message was corrected. Ids only. */
export function mapReplyCorrectionFlagged(input: {
  chatId: string; messageId: string; kind: 'edit' | 'delete'; action: 'flag' | 'draft_correction';
  replyIntentIds: readonly string[]; commitmentCount: number; draftId?: string;
}): CatalogEmission {
  return {
    event: 'reply.correction_flagged',
    data: {
      chatId: input.chatId, messageId: input.messageId, kind: input.kind, action: input.action,
      replyIntentIds: [...input.replyIntentIds], commitmentCount: input.commitmentCount,
      ...(input.draftId ? { draftId: input.draftId } : {}),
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

/** #580: one coverage watermark change, as catalog data (no message text). */
export function mapHistoryCoverageUpdated(
  coverage: HistoryCoverage,
  source: MessageIngestProvenance
): CatalogEmission {
  return {
    event: 'history.coverage_updated',
    data: {
      chatId: coverage.chatId,
      state: coverage.state,
      messageCount: coverage.messageCount,
      ...(coverage.oldestMessageAt !== undefined ? { oldestMessageAt: coverage.oldestMessageAt } : {}),
      ...(coverage.oldestMessageId ? { oldestMessageId: coverage.oldestMessageId } : {}),
      ...(coverage.newestMessageAt !== undefined ? { newestMessageAt: coverage.newestMessageAt } : {}),
      source,
      backfillStatus: coverage.backfill.status,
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
