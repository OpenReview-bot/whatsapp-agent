import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { cockpitNotifier } from '../pwa/notifications-browser';
import { api } from '../api/client';
import type { DashboardSync, SyncHealth } from '../lib/dashboard-sync';
import type { AgentDraft, ChatMessage, ChatSummary, SystemStatus } from '../api/types';
import { isRenderableHold } from '../api/draft-hold-guard';
import type { ModeratorThought } from './ModeratorDrawer';

/** Server-sent event parsing and the live event stream for the dashboard. */

export type EventPayload = Record<string, unknown>;

export function isRecord(value: unknown): value is EventPayload {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function optionalString(value: unknown) {
  return value === undefined || typeof value === 'string';
}

export function readEvent(event: MessageEvent<unknown>) {
  if (typeof event.data !== 'string') return undefined;
  const value: unknown = JSON.parse(event.data);
  return isRecord(value) ? value : undefined;
}

export function isMessageStatus(value: unknown): value is NonNullable<ChatMessage['status']> {
  return value === 'pending' || value === 'sent' || value === 'delivered' || value === 'read';
}

export function isChatMessage(value: EventPayload): value is EventPayload & ChatMessage {
  const { type, status, quotedMessage, reactions, deliveryState } = value;
  return typeof value.id === 'string' && typeof value.chatId === 'string' &&
    typeof value.sender === 'string' && typeof value.text === 'string' &&
    typeof value.timestamp === 'number' && typeof value.isFromMe === 'boolean' &&
    (type === 'text' || type === 'audio' || type === 'image' || type === 'video' || type === 'document' || type === 'other' || type === 'call') &&
    (status === undefined || isMessageStatus(status)) &&
    (deliveryState === undefined || deliveryState === 'queued' || deliveryState === 'attempting' ||
      deliveryState === 'uncertain' || deliveryState === 'failed') &&
    (value.lastAttemptAt === undefined || typeof value.lastAttemptAt === 'number') &&
    [value.editedAt, value.editCount, value.deletedAt].every((field) => field === undefined || typeof field === 'number') &&
    [value.senderName, value.mediaUrl, value.transcription, value.replyToId,
      value.sendIntentId, value.nativeMessageId].every(optionalString) &&
    (reactions === undefined || (Array.isArray(reactions) && reactions.every((emoji: unknown) => typeof emoji === 'string'))) &&
    (quotedMessage === undefined || (isRecord(quotedMessage) && typeof quotedMessage.id === 'string' &&
      typeof quotedMessage.sender === 'string' && typeof quotedMessage.text === 'string' &&
      optionalString(quotedMessage.senderName) && optionalString(quotedMessage.type)));
}

export function isRoutingTrace(value: unknown) {
  return value === undefined || (isRecord(value) && typeof value.selectedModel === 'string' &&
    (value.tier === 'trivial' || value.tier === 'standard' || value.tier === 'complex') &&
    typeof value.confidence === 'number' && typeof value.routerLatencyMs === 'number' &&
    typeof value.reason === 'string' && (value.bypassed === undefined || typeof value.bypassed === 'boolean'));
}

export function isDraft(value: EventPayload): value is EventPayload & AgentDraft {
  const { status, toolCall } = value;
  return [value.id, value.chatId, value.incomingMessageId, value.incomingText,
    value.proposedReply, value.reasoning].every((field) => typeof field === 'string') &&
    typeof value.confidence === 'number' && typeof value.createdAt === 'number' &&
    (status === 'pending' || status === 'approved' || status === 'rejected' || status === 'sent' || status === 'expired') &&
    (value.expiresAt === undefined || typeof value.expiresAt === 'number') &&
    // #416: any hold with a note renders; an unknown kind is a generic held draft, never hidden.
    (value.hold === undefined || isRenderableHold(value.hold)) &&
    (value.sendAsVoiceNote === undefined || typeof value.sendAsVoiceNote === 'boolean') &&
    isRoutingTrace(value.modelRouting) &&
    (toolCall === undefined || (isRecord(toolCall) && typeof toolCall.namespacedName === 'string' &&
      typeof toolCall.serverName === 'string' && typeof toolCall.toolName === 'string' && isRecord(toolCall.args) &&
      (toolCall.risk === 'readOnly' || toolCall.risk === 'mutating') &&
      optionalString(toolCall.reason) && optionalString(toolCall.proposedFollowUp)));
}

export function isThoughtDecision(value: unknown): value is ModeratorThought['decision'] {
  return isRecord(value) && typeof value.intent === 'string' &&
    typeof value.reasoning === 'string' && typeof value.confidence === 'number' &&
    isRoutingTrace(value.modelRouting) &&
    (value.automationStandDown === undefined || (isRecord(value.automationStandDown) &&
      (value.automationStandDown.outcome === 'draft' || value.automationStandDown.outcome === 'suppressed') &&
      typeof value.automationStandDown.handoffNote === 'string'));
}

export function isConnectionState(value: unknown): value is SystemStatus['state'] {
  return value === 'disconnected' || value === 'connecting' || value === 'qr_ready' ||
    value === 'pairing_code_ready' || value === 'connected' || value === 'failed';
}

export function readConnectedUser(value: unknown) {
  if (isRecord(value) && typeof value.id === 'string') {
    return { id: value.id, name: typeof value.name === 'string' ? value.name : undefined,
      phone: typeof value.phone === 'string' ? value.phone : undefined };
  }
  return undefined;
}

export async function refreshChats(setChats: (chats: ChatSummary[]) => void) {
  try {
    const response = await api.listChats();
    if (response.chats) setChats(response.chats);
  } catch (error) {
    console.warn('Failed to refresh chats:', error);
  }
}

export interface DashboardEventStreamDeps {
  setStatus: Dispatch<SetStateAction<SystemStatus | null>>;
  setChats: Dispatch<SetStateAction<ChatSummary[]>>;
  setSelectedChatId: Dispatch<SetStateAction<string | undefined>>;
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  setDrafts: Dispatch<SetStateAction<AgentDraft[]>>;
  syncRef: MutableRefObject<DashboardSync>;
  setSyncHealth: Dispatch<SetStateAction<SyncHealth>>;
  retryTimerRef: MutableRefObject<number | undefined>;
  streamDroppedRef: MutableRefObject<boolean>;
  setLatestThought: Dispatch<SetStateAction<ModeratorThought | undefined>>;
  setSecurityAlert: Dispatch<SetStateAction<{ chatId: string; reason: string; categories: string[] } | null>>;
  selectedChatIdRef: MutableRefObject<string | undefined>;
  setMobileView: Dispatch<SetStateAction<'list' | 'chat'>>;
  loadInitialData: () => Promise<void>;
  scheduleResync: () => void;
}

/** #1058: moves the cockpit to a page the way the back button does, so its page state follows the address. */
function openCockpitPath(path: string): void {
  window.focus();
  if (window.location.pathname === path) return;
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
}

/**
 * Server-sent events (SSE) for live streaming, mounted once per dashboard: messages, drafts,
 * receipts, chat and connection changes, with the #213 replay-or-resync contract.
 */
export function useDashboardEventStream({
  setStatus, setChats, setSelectedChatId, setMessages, setDrafts, syncRef, setSyncHealth,
  retryTimerRef, streamDroppedRef, setLatestThought, setSecurityAlert, selectedChatIdRef,
  setMobileView, loadInitialData, scheduleResync,
}: DashboardEventStreamDeps): void {
  useEffect(() => {
    const bootstrapTimer = window.setTimeout(() => void loadInitialData(), 0);

    const eventSource = new EventSource('/api/events');
    // #1058: the owner's local notifications ride the same stream; off until a switch in settings is on.
    const notifier = cockpitNotifier(() => (document.documentElement.lang === 'en' ? 'en' : 'ar'), {
      openChat: (chatId) => { openCockpitPath('/'); setSelectedChatId(chatId); setMobileView('chat'); },
      openPath: openCockpitPath,
    });
    for (const name of ['new_draft', 'call_updated', 'automation_standdown', 'security_alert', 'state_change', 'transport_alert']) {
      eventSource.addEventListener(name, (e: MessageEvent) => {
        try { void notifier.notify(name, readEvent(e)).catch(() => undefined); } catch { /* a malformed event notifies nobody */ }
      });
    }
    // #213: a reconnect replays missed events from Last-Event-ID; when the
    // gap is gone the server says so and the snapshot is reloaded instead.
    eventSource.addEventListener('resync_required', () => void loadInitialData());

    eventSource.addEventListener('state_change', (e: MessageEvent) => {
      try {
        const update = readEvent(e);
        if (!update || !isConnectionState(update.state) || typeof update.updatedAt !== 'number') return;
        const { state, updatedAt } = update;
        setStatus((prev) => ({
          ...prev,
          state,
          updatedAt,
          pendingDraftsCount: prev?.pendingDraftsCount ?? 0,
          connectedUser: 'connectedUser' in update ? readConnectedUser(update.connectedUser) : prev?.connectedUser,
          error: typeof update.error === 'string' ? update.error : undefined,
          qrDataUrl: typeof update.qrDataUrl === 'string' ? update.qrDataUrl : undefined,
          pairingCode: typeof update.pairingCode === 'string' ? update.pairingCode : undefined
        }));
      } catch {
        console.debug('[Dashboard] Ignored malformed state change');
      }
    });

    // #451: watchdog alert transitions update the connection surface live;
    // the next status load reconciles the full facts.
    eventSource.addEventListener('transport_alert', () => {
      setStatus((prev) => prev ? {
        ...prev,
        transportHealth: {
          mute: true,
          capability: prev.transportHealth?.capability ?? 'ack',
          episodeAgeMs: prev.transportHealth?.episodeAgeMs ?? 0,
          unackedCount: prev.transportHealth?.unackedCount ?? 0,
          transportFailureCount: prev.transportHealth?.transportFailureCount ?? 0,
          lastConfirmationAt: prev.transportHealth?.lastConfirmationAt ?? null,
          stuckConnecting: prev.transportHealth?.stuckConnecting ?? false,
          recycleAttemptsInWindow: prev.transportHealth?.recycleAttemptsInWindow ?? 0,
          alertActive: true,
        },
      } : prev);
    });

    eventSource.addEventListener('transport_alert_resolved', () => {
      setStatus((prev) => prev?.transportHealth ? {
        ...prev,
        transportHealth: { ...prev.transportHealth, mute: false, alertActive: false },
      } : prev);
    });

    // #453: webhook alert transitions update the sidebar badge live; the
    // payload summary is authoritative, the next status load reconciles.
    const onWebhookAlertEvent = (e: MessageEvent) => {
      try {
        const update = readEvent(e);
        const summary = update && typeof update === 'object' ? (update as { summary?: unknown }).summary : undefined;
        if (!summary || typeof summary !== 'object') return;
        const { active, acknowledged, oldestActiveAgeMs } = summary as {
          active?: unknown; acknowledged?: unknown; oldestActiveAgeMs?: unknown;
        };
        if (typeof active !== 'number' || typeof acknowledged !== 'number') return;
        setStatus((prev) => prev ? {
          ...prev,
          webhookAlerts: {
            active,
            acknowledged,
            ...(typeof oldestActiveAgeMs === 'number' ? { oldestActiveAgeMs } : {}),
          },
        } : prev);
      } catch {
        console.debug('[Dashboard] Ignored malformed webhook alert event');
      }
    };
    eventSource.addEventListener('crm_webhook_alert', onWebhookAlertEvent);
    eventSource.addEventListener('crm_webhook_alert_resolved', onWebhookAlertEvent);

    eventSource.addEventListener('open', () => {
      syncRef.current.noteStreamOpen();
      if (streamDroppedRef.current) {
        streamDroppedRef.current = false;
        void loadInitialData();
      }
    });

    eventSource.addEventListener('error', () => {
      streamDroppedRef.current = true;
      setSyncHealth(syncRef.current.noteStreamDrop());
      scheduleResync();
    });

    eventSource.addEventListener('new_message', (e: MessageEvent) => {
      try {
        const newMsg = readEvent(e);
        if (!newMsg || !isChatMessage(newMsg)) return;
        const activeId = selectedChatIdRef.current;
        if (activeId === newMsg.chatId) {
          setMessages((prev) => {
            if (prev.some((m) => m.id === newMsg.id)) return prev;
            return [...prev, newMsg];
          });
        }

        void refreshChats(setChats);
      } catch {
        console.debug('[Dashboard] Ignored malformed event');
      }
    });

    // #504: a live-location anchor pin moved — replace it in place.
    eventSource.addEventListener('message_updated', (e: MessageEvent) => {
      try {
        const updated = readEvent(e);
        if (!updated || !isChatMessage(updated)) return;
        if (selectedChatIdRef.current !== updated.chatId) return;
        setMessages((prev) => prev.map((message) => (message.id === updated.id ? updated : message)));
      } catch {
        console.debug('[Dashboard] Ignored malformed event');
      }
    });

    eventSource.addEventListener('message_status', (e: MessageEvent) => {
      try {
        const payload = readEvent(e);
        if (!payload) return;
        const { chatId, messageId, status: messageStatus } = payload;
        if (typeof chatId !== 'string' || typeof messageId !== 'string' || !isMessageStatus(messageStatus)) return;
        if (selectedChatIdRef.current !== chatId) return;
        setMessages((prev) => prev.map((message) =>
          message.id === messageId && message.isFromMe ? { ...message, status: messageStatus } : message
        ));
      } catch {
        console.debug('[Dashboard] Ignored malformed event');
      }
    });

    eventSource.addEventListener('send_intent', (e: MessageEvent) => {
      let chatId: unknown;
      try {
        chatId = readEvent(e)?.chatId;
      } catch {
        console.debug('[Dashboard] Ignored malformed send intent');
        return;
      }
      const refreshMessages = async () => {
        try {
          if (typeof chatId !== 'string' || chatId !== selectedChatIdRef.current) return;
          const response = await api.getMessages(chatId);
          if (chatId === selectedChatIdRef.current) setMessages(response.messages);
        } catch (error) {
          console.warn('[Delivery] Could not refresh message states:', error);
        }
      };
      void refreshMessages();
    });

    // #497: a poll vote/close changed the tally; refetch so the thread bubble
    // renders the store's hydrated snapshot, never a client-side guess.
    eventSource.addEventListener('poll_updated', (e: MessageEvent) => {
      let chatId: unknown;
      try {
        chatId = readEvent(e)?.chatId;
      } catch {
        console.debug('[Dashboard] Ignored malformed poll update');
        return;
      }
      void (async () => {
        try {
          if (typeof chatId !== 'string' || chatId !== selectedChatIdRef.current) return;
          const response = await api.getMessages(chatId);
          if (chatId === selectedChatIdRef.current) setMessages(response.messages);
        } catch (error) {
          console.warn('[Polls] Could not refresh poll tallies:', error);
        }
      })();
    });

    eventSource.addEventListener('agent_thought', (e: MessageEvent) => {
      try {
        const thought = readEvent(e);
        if (thought && typeof thought.chatId === 'string' && typeof thought.messageId === 'string' && isThoughtDecision(thought.decision)) {
          setLatestThought({ chatId: thought.chatId, messageId: thought.messageId, decision: thought.decision });
        }
      } catch {
        console.debug('[Dashboard] Ignored malformed event');
      }
    });

    eventSource.addEventListener('security_alert', (e: MessageEvent) => {
      try {
        const payload = readEvent(e);
        if (payload && typeof payload.chatId === 'string' && typeof payload.reason === 'string') {
          const categories = Array.isArray(payload.categories)
            ? payload.categories.filter((c): c is string => typeof c === 'string')
            : [];
          setSecurityAlert({ chatId: payload.chatId, reason: payload.reason, categories });
        }
      } catch {
        console.debug('[Dashboard] Ignored malformed security_alert event');
      }
    });

    eventSource.addEventListener('message_reaction', (e: MessageEvent) => {
      try {
        const payload = readEvent(e);
        if (!payload) return;
        const { chatId, messageId, emoji } = payload;
        const activeId = selectedChatIdRef.current;
        if (typeof chatId === 'string' && activeId === chatId && typeof messageId === 'string') {
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id === messageId) {
                const current = m.reactions || [];
                const updated = typeof emoji === 'string' && emoji
                  ? Array.from(new Set([...current, emoji]))
                  : current;
                return { ...m, reactions: updated };
              }
              return m;
            })
          );
        }
      } catch {
        console.debug('[Dashboard] Ignored malformed event');
      }
    });

    // #495: a sender edit corrects the bubble in place; a delete
    // tombstones it. Neither event carries superseded content.
    eventSource.addEventListener('message_edited', (e: MessageEvent) => {
      try {
        const payload = readEvent(e);
        if (!payload) return;
        const { chatId, messageId, text, editedAt, editCount } = payload;
        if (typeof chatId !== 'string' || typeof messageId !== 'string' || typeof text !== 'string') return;
        if (selectedChatIdRef.current === chatId) {
          setMessages((prev) => prev.map((message) =>
            message.id === messageId
              ? { ...message, text, editedAt: typeof editedAt === 'number' ? editedAt : message.editedAt, editCount: typeof editCount === 'number' ? editCount : message.editCount }
              : message
          ));
        }
        void refreshChats(setChats);
      } catch {
        console.debug('[Dashboard] Ignored malformed event');
      }
    });

    eventSource.addEventListener('message_deleted', (e: MessageEvent) => {
      try {
        const payload = readEvent(e);
        if (!payload) return;
        const { chatId, messageId, deletedAt } = payload;
        if (typeof chatId !== 'string' || typeof messageId !== 'string') return;
        if (selectedChatIdRef.current === chatId) {
          setMessages((prev) => prev.map((message) =>
            message.id === messageId
              ? { ...message, text: '', transcription: undefined, deletedAt: typeof deletedAt === 'number' ? deletedAt : Date.now() }
              : message
          ));
        }
        void refreshChats(setChats);
      } catch {
        console.debug('[Dashboard] Ignored malformed event');
      }
    });

    eventSource.addEventListener('new_draft', (e: MessageEvent) => {
      try {
        const draft = readEvent(e);
        if (draft && isDraft(draft)) {
          setDrafts((prev) => [draft, ...prev.filter((d) => d.id !== draft.id)]);
        }
      } catch {
        console.debug('[Dashboard] Ignored malformed event');
      }
    });

    eventSource.addEventListener('draft_updated', (e: MessageEvent) => {
      try {
        const payload = readEvent(e);
        if (typeof payload?.draftId === 'string') {
          setDrafts((prev) => prev.filter((d) => d.id !== payload.draftId));
        }
      } catch {
        console.debug('[Dashboard] Ignored malformed event');
      }
    });

    eventSource.addEventListener('chat_updated', () => {
      void refreshChats(setChats);
    });

    // #500: a call arrived or changed state. The timeline entry itself rides
    // new_message; this refresh keeps its outcome text and the chat list honest.
    const onCallEvent = (e: MessageEvent) => {
      try {
        const payload = readEvent(e);
        void refreshChats(setChats);
        const chatId = payload?.chatId;
        if (typeof chatId !== 'string' || chatId !== selectedChatIdRef.current) return;
        void (async () => {
          try {
            const response = await api.getMessages(chatId);
            if (chatId === selectedChatIdRef.current) setMessages(response.messages);
          } catch (error) {
            console.warn('[Calls] Could not refresh messages:', error);
          }
        })();
      } catch {
        console.debug('[Dashboard] Ignored malformed call event');
      }
    };
    eventSource.addEventListener('call.received', onCallEvent);
    eventSource.addEventListener('call_updated', onCallEvent);

    // #415: a stand-down holds or suppresses the reply; the draft itself arrives via
    // new_draft, this refresh keeps chat rows and counts honest for suppressions too.
    eventSource.addEventListener('automation_standdown', () => {
      void refreshChats(setChats);
    });

    eventSource.addEventListener('chat_deleted', (e: MessageEvent) => {
      try {
        const payload = readEvent(e);
        if (typeof payload?.chatId === 'string') {
          setChats((prev) => prev.filter((c) => c.id !== payload.chatId));
          if (selectedChatIdRef.current === payload.chatId) {
            setSelectedChatId(undefined);
            setMessages([]);
            setMobileView('list');
          }
        }
      } catch {
        console.debug('[Dashboard] Ignored malformed event');
      }
    });

    eventSource.addEventListener('messages_cleared', (e: MessageEvent) => {
      try {
        const payload = readEvent(e);
        if (typeof payload?.chatId === 'string' && selectedChatIdRef.current === payload.chatId) {
          setMessages([]);
        }
      } catch {
        console.debug('[Dashboard] Ignored malformed event');
      }
    });

    return () => {
      window.clearTimeout(bootstrapTimer);
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = undefined;
      eventSource.close();
      notifier.dispose();
    };
  // The setters and refs are stable (useState / useRef), so listing them never re-subscribes.
  }, [
    loadInitialData, scheduleResync, setStatus, setChats, setSelectedChatId, setMessages, setDrafts, syncRef,
    setSyncHealth, retryTimerRef, streamDroppedRef, setLatestThought, setSecurityAlert, selectedChatIdRef, setMobileView,
  ]);
}
