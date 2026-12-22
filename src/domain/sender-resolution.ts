/**
 * Sender display-name resolution, shared by the MCP rendering layer (#583)
 * and contact-centric retrieval (#582) so every surface derives identity
 * through one fallback chain: dossier/CRM name, direct-chat name,
 * participant push name, canonical phone, raw JID — with the winning level
 * recorded as `nameSource` so consumers can judge reliability. Unknown LID
 * senders resolve to an honest `unknown` marker with the JID preserved.
 * Resolution reads only names keyed by JIDs already present in the records
 * being resolved; it leaks nothing beyond the existing read scope.
 */

import { sanitizeUntrustedPromptLabel } from '../ai/context-tiers';
import type { ChatMessage } from './types';

export type MessageOrigin = 'customer' | 'owner' | 'agent' | 'system';
export type NameSource = 'owner' | 'dossier' | 'chat' | 'push_name' | 'phone' | 'jid';

/** Name lookups keyed by sender JID; wired to the memory store by callers. */
export interface SenderLookup {
  dossierName?: (jid: string) => string | undefined;
  chatName?: (jid: string) => string | undefined;
  canonicalizeJid?: (jid: string) => string;
}

export interface SenderResolution {
  senderJid: string;
  senderName: string;
  nameSource: NameSource;
  origin: MessageOrigin;
}

function phoneFromJid(jid: string): string | undefined {
  const match = /^(\d{5,15})@s\.whatsapp\.net$/.exec(jid);
  return match ? `+${match[1]}` : undefined;
}

export function resolveSender(message: ChatMessage, lookup: SenderLookup = {}): SenderResolution {
  if (message.isFromMe) {
    return { senderJid: message.sender, senderName: 'me', nameSource: 'owner', origin: 'owner' };
  }
  let jid = message.sender;
  if (lookup.canonicalizeJid) {
    try {
      jid = lookup.canonicalizeJid(jid) || jid;
    } catch {
      jid = message.sender;
    }
  }
  const dossier = lookup.dossierName?.(jid)?.trim();
  if (dossier && dossier !== jid) return { senderJid: jid, senderName: sanitizeUntrustedPromptLabel(dossier), nameSource: 'dossier', origin: 'customer' };
  const chat = lookup.chatName?.(jid)?.trim();
  // Chat records fall back to the JID itself as display name; that is not a name.
  if (chat && chat !== jid) return { senderJid: jid, senderName: sanitizeUntrustedPromptLabel(chat), nameSource: 'chat', origin: 'customer' };
  const push = message.senderName?.trim();
  if (push) return { senderJid: jid, senderName: sanitizeUntrustedPromptLabel(push), nameSource: 'push_name', origin: 'customer' };
  const phone = phoneFromJid(jid);
  if (phone) return { senderJid: jid, senderName: phone, nameSource: 'phone', origin: 'customer' };
  return { senderJid: jid, senderName: 'unknown', nameSource: 'jid', origin: 'customer' };
}
