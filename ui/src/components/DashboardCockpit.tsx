import { lazy, Suspense, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useAccountSwitchGuard } from '../account-switch';
import { BookOpen, Blocks, CalendarDays, CircleDashed, Kanban, MessageCircle, PanelRight, Radio, Settings2, Smartphone, Users, Webhook, Wifi, WifiOff, X } from 'lucide-react';
import { StatusDot } from './ui/status-dot';
import { AppShell } from './layout/AppShell';
import type { SidebarGroup, SidebarItem } from './layout/AppSidebar';
import { api } from '../api/client';
import { ChatRequestCoordinator } from '../lib/chat-request-coordinator';
import { DashboardSync, type SyncHealth } from '../lib/dashboard-sync';
import { featureEnabled, type CapabilityRow } from '../lib/capabilities';
import type { AgentDraft, AgentMode, ChatMessage, ConversationStatus, GroupPolicy, ChatSummary, ModeratorPersona, PolicyConfig, SystemStatus } from '../api/types';
import { isRenderableHold } from '../api/draft-hold-guard';
import { ChatList } from './ChatList';
import { ChatThread } from './ChatThread';
import { ModeratorDrawer, type ModeratorThought } from './ModeratorDrawer';
import { PairingModal } from './PairingModal';
import { OwnerSignOutButton } from './OwnerAccessGate';
import { useOwnerAccess } from './owner-access-context';
import { useLocale } from '../locale-context';
import { sendThenRefresh } from '../lib/owner-send';
import { usePendingApprovalsTitle } from '../hooks/usePendingApprovalsTitle';

const LazyTeamCoordinatorPage = lazy(() =>
  import('./team-coordinator/TeamCoordinatorPage').then(mod => ({ default: mod.TeamCoordinatorPage })),
);

const LazyCrmHubPage = lazy(() =>
  import('./CrmHubPage').then(mod => ({ default: mod.CrmHubPage })),
);

// Full-page surfaces (broadcast studio, brand brain, Status) load on navigation
// so the cockpit chunk stays inside the production budget.
const LazyBroadcastPage = lazy(() =>
  import('./BroadcastPage').then(mod => ({ default: mod.BroadcastPage })),
);

const LazyBrandBrainPage = lazy(() =>
  import('./BrandBrainPage').then(mod => ({ default: mod.BrandBrainPage })),
);

const LazyStatusPage = lazy(() =>
  import('./StatusPage').then(mod => ({ default: mod.StatusPage })),
);

const LazyAgendaPage = lazy(() =>
  import('./AgendaPage').then(mod => ({ default: mod.AgendaPage })),
);

// #224: integration authoring loads only when the owner opens it.
const LazyIntegrationsPage = lazy(() =>
  import('./IntegrationsPage').then(mod => ({ default: mod.IntegrationsPage })),
);

// Settings load on navigation too; their styles stay global in app-styles.css.
const LazyPersonaSettingsPage = lazy(() =>
  import('./PersonaSettingsPage').then(mod => ({ default: mod.PersonaSettingsPage })),
);


const handleConnect = async (phone?: string, refresh?: boolean) => {
  await api.connect(phone, refresh);
};

const handleDisconnect = async () => {
  await api.disconnect();
};

type EventPayload = Record<string, unknown>;

function isRecord(value: unknown): value is EventPayload {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown) {
  return value === undefined || typeof value === 'string';
}

function readEvent(event: MessageEvent<unknown>) {
  if (typeof event.data !== 'string') return undefined;
  const value: unknown = JSON.parse(event.data);
  return isRecord(value) ? value : undefined;
}

function isMessageStatus(value: unknown): value is NonNullable<ChatMessage['status']> {
  return value === 'pending' || value === 'sent' || value === 'delivered' || value === 'read';
}

function isChatMessage(value: EventPayload): value is EventPayload & ChatMessage {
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

function isRoutingTrace(value: unknown) {
  return value === undefined || (isRecord(value) && typeof value.selectedModel === 'string' &&
    (value.tier === 'trivial' || value.tier === 'standard' || value.tier === 'complex') &&
    typeof value.confidence === 'number' && typeof value.routerLatencyMs === 'number' &&
    typeof value.reason === 'string' && (value.bypassed === undefined || typeof value.bypassed === 'boolean'));
}

function isDraft(value: EventPayload): value is EventPayload & AgentDraft {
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

function isThoughtDecision(value: unknown): value is ModeratorThought['decision'] {
  return isRecord(value) && typeof value.intent === 'string' &&
    typeof value.reasoning === 'string' && typeof value.confidence === 'number' &&
    isRoutingTrace(value.modelRouting) &&
    (value.automationStandDown === undefined || (isRecord(value.automationStandDown) &&
      (value.automationStandDown.outcome === 'draft' || value.automationStandDown.outcome === 'suppressed') &&
      typeof value.automationStandDown.handoffNote === 'string'));
}

function isConnectionState(value: unknown): value is SystemStatus['state'] {
  return value === 'disconnected' || value === 'connecting' || value === 'qr_ready' ||
    value === 'pairing_code_ready' || value === 'connected' || value === 'failed';
}

function readConnectedUser(value: unknown) {
  if (isRecord(value) && typeof value.id === 'string') {
    return { id: value.id, name: typeof value.name === 'string' ? value.name : undefined,
      phone: typeof value.phone === 'string' ? value.phone : undefined };
  }
  return undefined;
}

async function refreshChats(setChats: (chats: ChatSummary[]) => void) {
  try {
    const response = await api.listChats();
    if (response.chats) setChats(response.chats);
  } catch (error) {
    console.warn('Failed to refresh chats:', error);
  }
}

export function DashboardCockpit() {
  // #219: reload when the account behind this address changes, so nothing stale stays on screen.
  useAccountSwitchGuard();
  const { language, setLanguage, direction, tr } = useLocale();
  const ownerAccess = useOwnerAccess();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState(false);
  const handleSignOut = async () => {
    setSigningOut(true);
    setSignOutError(false);
    try { await ownerAccess.signOut(); }
    catch { setSignOutError(true); }
    finally { setSigningOut(false); }
  };
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [selectedChatId, setSelectedChatId] = useState<string | undefined>();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [drafts, setDrafts] = useState<AgentDraft[]>([]);
  const [persona, setPersona] = useState<ModeratorPersona | undefined>();
  const [personaConfigured, setPersonaConfigured] = useState(true);
  const policyRef = useRef<PolicyConfig | undefined>(undefined);
  const [personaLoadFailed, setPersonaLoadFailed] = useState(false);
  // WA-026: explicit freshness model; a failed refresh keeps the last known
  // good snapshot and surfaces stale/error instead of an empty success.
  const syncRef = useRef(new DashboardSync());
  const [syncHealth, setSyncHealth] = useState<SyncHealth>('loading');
  const retryTimerRef = useRef<number | undefined>(undefined);
  const streamDroppedRef = useRef(false);
  const [latestThought, setLatestThought] = useState<ModeratorThought>();
  const [securityAlert, setSecurityAlert] = useState<{ chatId: string; reason: string; categories: string[] } | null>(null);

  const settingsPathRef = useRef(typeof window !== 'undefined' && window.location.pathname.startsWith('/settings') ? window.location.pathname : '/settings/general');
  const recordSettingsPath = useCallback((path: string) => { settingsPathRef.current = path; }, []);
  const leaveGuardRef = useRef<((target: () => void) => void) | null>(null);
  const registerLeaveGuard = useCallback((guard: ((target: () => void) => void) | null) => { leaveGuardRef.current = guard; }, []);
  const guardNavigation = (target: () => void) => { if (leaveGuardRef.current) leaveGuardRef.current(target); else target(); };
  // Ref to always have the latest selectedChatId in SSE and polling callbacks
  const selectedChatIdRef = useRef<string | undefined>(selectedChatId);
  // WA-020: generation-gated request cycles; stale responses never apply.
  const messageSyncRef = useRef(new ChatRequestCoordinator());
  // WA-024: transport feature capabilities; unsupported actions are hidden.
  const [capabilityRows, setCapabilityRows] = useState<CapabilityRow[]>([]);
  useEffect(() => {
    selectedChatIdRef.current = selectedChatId;
  }, [selectedChatId]);

  // Modals state
  const [isPairingOpen, setIsPairingOpen] = useState(false);
  const [page, setPage] = useState<'chats' | 'settings' | 'brain' | 'broadcast' | 'status' | 'team' | 'crm' | 'agenda' | 'integrations'>(() =>
    typeof window !== 'undefined' && (window.location.pathname === '/settings' || window.location.pathname.startsWith('/settings/')) ? 'settings' :
    typeof window !== 'undefined' && (window.location.pathname === '/brand-brain' || window.location.pathname === '/customization') ? 'brain' :
    typeof window !== 'undefined' && window.location.pathname === '/crm' ? 'crm' :
    typeof window !== 'undefined' && window.location.pathname === '/agenda' ? 'agenda' :
    typeof window !== 'undefined' && window.location.pathname === '/integrations' ? 'integrations' :
    typeof window !== 'undefined' && window.location.pathname === '/broadcast' ? 'broadcast' :
    typeof window !== 'undefined' && window.location.pathname === '/status' ? 'status' :
    typeof window !== 'undefined' && (window.location.pathname === '/team-coordinator' || window.location.pathname === '/team') ? 'team' : 'chats'
  );
  const [inspectorView, setInspectorView] = useState<'assistant' | 'drafts' | 'memory'>('assistant');
  const [assistantTab, setAssistantTab] = useState('review');
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorExpanded, setInspectorExpanded] = useState(false);
  const [compactScreen, setCompactScreen] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 1360px)').matches
  );

  useEffect(() => {
    const onPopState = () => {
      const targetPath = window.location.pathname;
      const nextPage = (targetPath === '/settings' || targetPath.startsWith('/settings/')) ? 'settings' :
      (window.location.pathname === '/brand-brain' || window.location.pathname === '/customization') ? 'brain' :
      window.location.pathname === '/crm' ? 'crm' :
      window.location.pathname === '/agenda' ? 'agenda' :
      window.location.pathname === '/integrations' ? 'integrations' :
      window.location.pathname === '/broadcast' ? 'broadcast' :
      window.location.pathname === '/status' ? 'status' :
      (window.location.pathname === '/team-coordinator' || window.location.pathname === '/team') ? 'team' : 'chats';
      if (nextPage === 'settings') settingsPathRef.current = targetPath;
      if (nextPage !== 'settings' && leaveGuardRef.current) {
        const targetState = window.history.state;
        let approved = false;
        leaveGuardRef.current(() => { approved = true; window.history.replaceState(targetState,'',targetPath); setPage(nextPage); });
        if (!approved) window.history.pushState({waSettings:true}, '', settingsPathRef.current);
      } else setPage(nextPage);
    };
    window.addEventListener('popstate', onPopState);
    const query = window.matchMedia('(max-width: 1360px)');
    const onViewportChange = (event: MediaQueryListEvent) => {
      setCompactScreen(event.matches);
      setInspectorOpen(false);
    };
    query.addEventListener('change', onViewportChange);
    return () => {
      window.removeEventListener('popstate', onPopState);
      query.removeEventListener('change', onViewportChange);
    };
  }, []);
  const [mobileView, setMobileView] = useState<'list' | 'chat'>('list');

  // Load initial data. WA-026: failures keep the last known good snapshot and
  // flip the dashboard to stale/error; they are never converted to empty lists.
  const loadInitialData = useCallback(async () => {
    const sync = syncRef.current;
    const [statusRes, chatsRes, draftsRes, personaRes, capsRes] = await Promise.allSettled([
      api.getStatus(),
      api.listChats(),
      api.listDrafts(),
      api.getPersona(),
      api.getRuntimeCapabilities()
    ]);

    let coreFailure: unknown = null;
    if (statusRes.status === 'rejected') coreFailure = statusRes.reason;
    else setStatus(statusRes.value);
    if (capsRes.status === 'fulfilled' && capsRes.value.capabilities) setCapabilityRows(capsRes.value.capabilities);
    if (chatsRes.status === 'rejected') {
      coreFailure = coreFailure ?? chatsRes.reason;
    } else if (Array.isArray(chatsRes.value.chats)) {
      sync.noteSnapshot();
      setChats(chatsRes.value.chats);
      setSelectedChatId((prev) => {
        const exists = chatsRes.value.chats.some((c: { id: string }) => c.id === prev);
        const firstChat = chatsRes.value.chats[0];
        return (!prev || !exists) && firstChat ? firstChat.id : prev;
      });
    }
    if (draftsRes.status === 'rejected') {
      coreFailure = coreFailure ?? draftsRes.reason;
    } else if (draftsRes.value.drafts) {
      setDrafts(draftsRes.value.drafts);
    }
    if (personaRes.status === 'fulfilled') {
      setPersona(personaRes.value.persona);
      setPersonaConfigured(personaRes.value.personaConfigured !== false);
      policyRef.current = personaRes.value.policy;
      setPersonaLoadFailed(false);
    } else {
      setPersonaLoadFailed(true);
    }
    const failed = statusRes.status === 'rejected' || chatsRes.status === 'rejected' || draftsRes.status === 'rejected';
    setSyncHealth(failed ? sync.noteLoadFailure(coreFailure) : sync.noteLoadSuccess());
  }, []);

  // WA-026: bounded automatic resync while the live stream is down. The budget
  // is finite; a manual retry or a stream reconnect re-arms it.
  const scheduleResync = useCallback(() => {
    if (retryTimerRef.current !== undefined) return;
    const attempt = () => {
      const delay = syncRef.current.nextRetryDelayMs();
      if (delay === null) return;
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = undefined;
        void loadInitialData().finally(() => {
          if (streamDroppedRef.current) attempt();
        });
      }, delay);
    };
    attempt();
  }, [loadInitialData]);

  const handleSyncRetry = useCallback(() => {
    syncRef.current.resetRetries();
    setSyncHealth('loading');
    void loadInitialData().finally(() => {
      if (streamDroppedRef.current) scheduleResync();
    });
  }, [loadInitialData, scheduleResync]);

  // Continuous Harvest Sync: Poll active chat messages every 2.5s for seamless resilience
  useEffect(() => {
    if (!selectedChatId) return undefined;

    // WA-020: begin a new request cycle; the previous chat's outstanding
    // fetches are aborted and their late responses are ignored.
    const sync = messageSyncRef.current;
    const token = sync.begin(selectedChatId);

    // Immediately fetch messages when chat is selected
    const loadMessages = async () => {
      try {
        const res = await api.getMessages(selectedChatId, { signal: token.signal });
        if (sync.isCurrent(token)) setMessages(res.messages || []);
      } catch (error) {
        if (!token.signal.aborted) console.error(error);
      }
    };
    void loadMessages();

    const harvestTimer = setInterval(async () => {
      if (!sync.isCurrent(token)) return;
      try {
        const res = await api.getMessages(selectedChatId, { signal: token.signal });
        if (!sync.isCurrent(token)) return;
        if (res.messages && Array.isArray(res.messages)) {
          setMessages((prev) => {
            if (prev.length !== res.messages.length) return res.messages;
            const isDifferent = res.messages.some((newMsg, idx) => {
              const oldMsg = prev[idx];
              return (
                !oldMsg ||
                oldMsg.id !== newMsg.id ||
                oldMsg.status !== newMsg.status ||
                oldMsg.deliveryState !== newMsg.deliveryState ||
                oldMsg.lastAttemptAt !== newMsg.lastAttemptAt ||
                oldMsg.nativeMessageId !== newMsg.nativeMessageId ||
                (oldMsg.reactions?.length ?? 0) !== (newMsg.reactions?.length ?? 0)
              );
            });
            return isDifferent ? res.messages : prev;
          });
        }
      } catch (err) {
        if (!token.signal.aborted) console.debug('[App] Background message sync:', err);
      }
    }, 15000);

    return () => {
      clearInterval(harvestTimer);
      sync.cancelAll();
    };
  }, [selectedChatId]);

  // Periodic Chat List Drift-Sync: Low-frequency background sync (15s)
  useEffect(() => {
    const chatListTimer = setInterval(async () => {
      try {
        const res = await api.listChats();
        if (res.chats && Array.isArray(res.chats)) {
          setChats(res.chats);
          setSelectedChatId((prev) => {
            const exists = res.chats.some((c: { id: string }) => c.id === prev);
            const firstChat = res.chats[0];
            return (!prev || !exists) && firstChat ? firstChat.id : prev;
          });
        }
        setSyncHealth(syncRef.current.noteLoadSuccess());
      } catch (err) {
        console.debug('[App] Background chat list sync:', err);
        setSyncHealth(syncRef.current.noteLoadFailure(err));
      }
    }, 15000);

    return () => clearInterval(chatListTimer);
  }, []);

  // Setup Server-Sent Events (SSE) for live streaming (mounted once)
  useEffect(() => {
    const bootstrapTimer = window.setTimeout(() => void loadInitialData(), 0);

    const eventSource = new EventSource('/api/events');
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
    };
  }, [loadInitialData, scheduleResync]);

  // Handlers
  const handleSendMessage = async (text: string, replyToMessageId?: string, clientMutationId?: string) => {
    if (!selectedChatId) return;
    const chatId = selectedChatId;
    // Ignore the refresh if the user switched chats while the send was in flight.
    await sendThenRefresh({
      send: () => api.sendMessage(chatId, text, replyToMessageId, clientMutationId),
      refresh: () => api.getMessages(chatId),
      isCurrent: () => selectedChatIdRef.current === chatId,
      apply: setMessages
    });
  };

  const handleRetrySendIntent = async (intentId: string, clientMutationId: string) => {
    if (!selectedChatId) return;
    const chatId = selectedChatId;
    await sendThenRefresh({
      send: () => api.retrySendIntent(intentId, clientMutationId),
      refresh: () => api.getMessages(chatId),
      isCurrent: () => selectedChatIdRef.current === chatId,
      apply: setMessages
    });
  };

  const handleSendReaction = async (messageId: string, emoji: string) => {
    if (!selectedChatId) return;
    await api.sendReaction(selectedChatId, messageId, emoji);
  };

  const handleChangeMode = async (mode: AgentMode) => {
    if (!selectedChatId) return;
    await api.setChatMode(selectedChatId, mode);
    setChats((prev) =>
      prev.map((c) => (c.id === selectedChatId ? { ...c, agentMode: mode } : c))
    );
  };

  const handleChangeStatus = async (nextStatus: ConversationStatus) => {
    if (!selectedChatId) return;
    await api.setConversationStatus(selectedChatId, nextStatus);
    setChats((prev) =>
      prev.map((c) => (c.id === selectedChatId ? { ...c, conversationStatus: nextStatus } : c))
    );
  };

  const handleChangeAssignee = async (assignee: string | null) => {
    if (!selectedChatId) return;
    await api.setConversationAssignee(selectedChatId, assignee);
    setChats((prev) =>
      prev.map((c) => (c.id === selectedChatId ? { ...c, assignee: assignee ?? undefined } : c))
    );
  };

  const handleChangeGroupPolicy = async (policy: GroupPolicy) => {
    if (!selectedChatId) return;
    await api.setGroupPolicy(selectedChatId, policy);
    setChats((prev) =>
      prev.map((c) => (c.id === selectedChatId ? { ...c, groupPolicy: policy } : c))
    );
  };

  const handleApproveDraft = async (draftId: string, editedText?: string, asVoice?: boolean) => {
    if (!(await api.approveDraft(draftId, editedText, asVoice)).success) throw new Error("Draft approval failed");
    setDrafts((prev) => prev.filter((d) => d.id !== draftId));
  };

  const handleDeleteChat = async (chatId: string) => {
    await api.deleteChat(chatId);
    setChats((prev) => prev.filter((c) => c.id !== chatId));
    if (selectedChatId === chatId) {
      setSelectedChatId(undefined);
      setMessages([]);
      setMobileView('list');
    }
  };

  const handleClearChatMessages = async (chatId: string) => {
    await api.clearChatMessages(chatId);
    if (selectedChatId === chatId) {
      setMessages([]);
    }
  };

  const handleRejectDraft = async (draftId: string) => {
    if (!(await api.rejectDraft(draftId)).success) throw new Error("Draft rejection failed");
    setDrafts((prev) => prev.filter((d) => d.id !== draftId));
  };

  const handleSavePersona = async (updatedPersona: Partial<ModeratorPersona>, updatedPolicy?: Partial<PolicyConfig>) => {
    const result = await api.updatePersona(updatedPersona, updatedPolicy);
    if (!result.success) throw new Error("Assistant settings were not saved");
    setPersona(result.persona);
    setPersonaConfigured(result.personaConfigured !== false);
    policyRef.current = result.policy;
    return result.persona;
  };

  const selectedChat = chats.find((c) => c.id === selectedChatId);
  const draftContacts = useMemo(
    () => Object.fromEntries(chats.map((c) => [c.id, { name: c.name, phone: c.phoneNumber }])),
    [chats]
  );
  const pendingDraftChatIds = drafts.filter((draft) => draft.status === 'pending').map((draft) => draft.chatId);
  usePendingApprovalsTitle(pendingDraftChatIds.length);

  const selectChat = (chatId: string) => {
    setSelectedChatId(chatId);
    setMobileView('chat');
    setInspectorView('assistant');
    setAssistantTab('review');
    setInspectorOpen(false);
  };

  const openInspector = (view: 'assistant' | 'drafts' | 'memory') => {
    setInspectorView(view);
    if (view === 'assistant') setAssistantTab('review');
    setInspectorExpanded(!compactScreen);
    setInspectorOpen(compactScreen);
  };

  const inspectorVisible = compactScreen ? inspectorOpen : inspectorExpanded;
  const closeInspector = () => {
    setInspectorOpen(false);
    setInspectorExpanded(false);
  };
  const toggleInspector = () => {
    if (inspectorVisible) closeInspector();
    else {
      setInspectorView('assistant');
      setInspectorExpanded(!compactScreen);
      setInspectorOpen(compactScreen);
    }
  };
  useEffect(() => {
    if (!inspectorVisible || page !== 'chats') return undefined;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open], [role="dialog"], [role="menu"][data-state="open"]')) return;
      setInspectorOpen(false);
      setInspectorExpanded(false);
      document.querySelector<HTMLButtonElement>('.wa-header-agent-trigger')?.focus();
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [inspectorVisible, page]);

  const openSettings = () => {
    if (page === 'settings') return;
    settingsPathRef.current = '/settings/general';
    window.history.pushState({ waSettings: true }, '', settingsPathRef.current);
    setPage('settings');
    setInspectorOpen(false);
  };
  const openBrain = () => {
    if (page === 'brain') return;
    window.history.pushState({ waBrain: true }, '', '/brand-brain');
    setPage('brain');
    setInspectorOpen(false);
  };
  const closeBrain = () => {
    if (window.history.state?.waBrain) window.history.back();
    else { window.history.replaceState(null, '', '/'); setPage('chats'); }
  };
  const openBroadcast = () => {
    if (page === 'broadcast') return;
    window.history.pushState({ waBroadcast: true }, '', '/broadcast');
    setPage('broadcast');
    setInspectorOpen(false);
  };
  const closeBroadcast = () => {
    if (window.history.state?.waBroadcast) window.history.back();
    else { window.history.replaceState(null, '', '/'); setPage('chats'); }
  };
  const openStatus = () => {
    if (page === 'status') return;
    window.history.pushState({ waStatus: true }, '', '/status');
    setPage('status');
    setInspectorOpen(false);
  };
  const closeStatus = () => {
    if (window.history.state?.waStatus) window.history.back();
    else { window.history.replaceState(null, '', '/'); setPage('chats'); }
  };
  const openTeam = () => {
    window.history.pushState({ waTeam: true }, '', '/team');
    setPage('team');
  };
  const closeTeam = () => {
    if (window.history.state?.waTeam) window.history.back();
    else { window.history.replaceState(null, '', '/'); setPage('chats'); }
  };
  const openCrm = () => {
    if (page === 'crm') return;
    window.history.pushState({ waCrm: true }, '', '/crm');
    setPage('crm');
    setInspectorOpen(false);
  };
  const closeCrm = () => {
    if (window.history.state?.waCrm) window.history.back();
    else { window.history.replaceState(null, '', '/'); setPage('chats'); }
  };
  const [agendaContactId, setAgendaContactId] = useState('');
  const openAgenda = () => {
    if (page === 'agenda') return;
    window.history.pushState({ waAgenda: true }, '', '/agenda');
    setPage('agenda');
    setInspectorOpen(false);
  };
  const openAgendaForContact = (chatId: string) => {
    setAgendaContactId(chatId);
    openAgenda();
  };
  const closeAgenda = () => {
    if (window.history.state?.waAgenda) window.history.back();
    else { window.history.replaceState(null, '', '/'); setPage('chats'); }
  };
  const openIntegrations = () => {
    if (page === 'integrations') return;
    window.history.pushState({ waIntegrations: true }, '', '/integrations');
    setPage('integrations');
    setInspectorOpen(false);
  };
  const closeIntegrations = () => {
    if (window.history.state?.waIntegrations) window.history.back();
    else { window.history.replaceState(null, '', '/'); setPage('chats'); }
  };
  const closeSettings = () => {
    window.history.replaceState(null, '', '/');
    setPage('chats');
  };

  const navigateToInbox = (view: 'assistant' | 'drafts' | 'memory') => {
    guardNavigation(() => {
      if (page !== 'chats') {
        window.history.replaceState(null, '', '/');
        setPage('chats');
      }
      if (view === 'assistant') {
        setInspectorView('assistant');
        setInspectorOpen(false);
        setMobileView('list');
      } else {
        openInspector(view);
      }
    });
  };

  const pageTitles: Record<typeof page, string> = {
    chats: tr('الدردشات', 'Inbox'),
    settings: tr('الإعدادات', 'Settings'),
    brain: tr('التخصيص', 'Customization'),
    broadcast: tr('البث الذكي', 'Broadcast'),
    status: tr('حالة واتساب', 'WhatsApp Status'),
    team: tr('الفريق', 'Team'),
    crm: tr('CRM', 'CRM'),
    agenda: tr('الأجندة', 'Agenda'),
    integrations: tr('الـ Integrations', 'Integrations'),
  };

  const sidebarGroups: SidebarGroup[] = [
    {
      id: 'workspace',
      heading: tr('مساحة العمل', 'Workspace'),
      items: [
        {
          id: 'chats',
          label: tr('الدردشات', 'Inbox'),
          ariaLabel: tr('الدردشات', 'Inbox'),
          icon: <MessageCircle size={17} />,
          active: page === 'chats',
          badge: pendingDraftChatIds.length > 0 ? pendingDraftChatIds.length : undefined,
          onClick: () => navigateToInbox('assistant'),
        },
        {
          id: 'broadcast',
          label: tr('البث الذكي', 'Broadcast'),
          ariaLabel: tr('البث الذكي', 'Broadcast'),
          icon: <Radio size={17} />,
          active: page === 'broadcast',
          onClick: () => guardNavigation(openBroadcast),
        },
        {
          id: 'status',
          label: tr('حالة واتساب', 'WhatsApp Status'),
          ariaLabel: tr('حالة واتساب', 'WhatsApp Status'),
          icon: <CircleDashed size={17} />,
          active: page === 'status',
          onClick: () => guardNavigation(openStatus),
        },
        {
          id: 'brain',
          label: tr('التخصيص', 'Customization'),
          ariaLabel: tr('التخصيص', 'Customization'),
          icon: <BookOpen size={17} />,
          active: page === 'brain',
          onClick: () => guardNavigation(openBrain),
        },
        {
          id: 'team',
          label: tr('الفريق', 'Team'),
          ariaLabel: tr('الفريق', 'Team'),
          icon: <Users size={17} />,
          active: page === 'team',
          onClick: () => guardNavigation(openTeam),
        },
        {
          id: 'crm',
          label: 'CRM',
          ariaLabel: 'CRM',
          icon: <Kanban size={17} />,
          active: page === 'crm',
          onClick: () => guardNavigation(openCrm),
        },
        {
          id: 'agenda',
          label: tr('الأجندة', 'Agenda'),
          ariaLabel: tr('الأجندة', 'Agenda'),
          icon: <CalendarDays size={17} />,
          active: page === 'agenda',
          onClick: () => guardNavigation(openAgenda),
        },
        {
          id: 'integrations',
          label: tr('الـ Integrations', 'Integrations'),
          ariaLabel: tr('الـ Integrations', 'Integrations'),
          icon: <Blocks size={17} />,
          active: page === 'integrations',
          onClick: () => guardNavigation(openIntegrations),
        },
      ],
    },
  ];

  // #451: connected-but-silent must not read as healthy. The watchdog
  // recycles the socket; while mute lasts (or its alert is active) the
  // device label says so instead of a plain "Connected".
  const transportMute = status?.transportHealth?.mute === true || status?.transportHealth?.alertActive === true;
  const deviceStatusLabel =
    status?.state === 'connected' && transportMute
      ? tr('متصل لكن صامت — جارٍ الإصلاح التلقائي', 'Connected but silent — auto-repair running')
      : status?.state === 'connected'
      ? tr('متصل', 'Connected')
      : status?.state === 'connecting'
      ? tr('جارٍ الاتصال...', 'Connecting...')
      : status?.state === 'qr_ready' || status?.state === 'pairing_code_ready'
      ? tr('بانتظار مسح الرمز أو الربط', 'Awaiting pairing')
      : status?.state === 'failed'
      ? tr('فشل الاتصال', 'Connection failed')
      : tr('غير متصل', 'Disconnected');

  // #413: Meta phone quality + messaging tier, with freshness named — a stale
  // or unavailable health signal is never shown as healthy.
  const metaHealth = status?.metaPhoneHealth;
  const metaHealthLabel = !metaHealth
    ? ''
    : metaHealth.unavailable || metaHealth.state === 'unavailable' || metaHealth.state === 'pending'
      ? tr('صحة رقم Meta غير متاحة', 'Meta number health unavailable')
      : `${tr('جودة Meta', 'Meta quality')} ${metaHealth.qualityRating ?? 'UNKNOWN'} · ${metaHealth.messagingLimitState === 'unavailable'
        ? tr('الحد غير متاح', 'tier unavailable')
        : metaHealth.messagingLimit?.kind === 'unlimited'
          ? tr('غير محدود', 'unlimited')
          : metaHealth.messagingLimit?.perDay
            ? `${metaHealth.messagingLimit.perDay.toLocaleString()}/${tr('يوم', 'day')}`
            : tr('حد غير معروف', 'unknown tier')}${metaHealth.stale ? ` (${tr('بيانات قديمة', 'stale')})` : ''}`;
  const metaHealthVariant: 'success' | 'neutral' = !metaHealth || metaHealth.unavailable || metaHealth.state === 'unavailable' || metaHealth.state === 'pending'
    ? 'neutral'
    : metaHealth.qualityRating === 'GREEN' && !metaHealth.stale && metaHealth.messagingLimitState !== 'unavailable'
      ? 'success'
      : 'neutral';

  // #494: proxied egress is visible where the owner looks, with its
  // reachability named — a configured-but-dead proxy fails closed, so
  // the label must never read as healthy while it is unreachable.
  const egressProxy = status?.transportHealth?.egressProxy;
  const egressProxyLabel = !egressProxy?.configured
    ? ''
    : egressProxy.state === 'reachable'
      ? `${tr('بروكسي الخروج', 'Egress proxy')} ${egressProxy.endpoint ?? ''} · ${tr('يعمل', 'reachable')}`
      : egressProxy.state === 'invalid'
        ? tr('بروكسي الخروج: إعداد غير صالح — الاتصال متوقف', 'Egress proxy: invalid config — connection refused')
        : egressProxy.state === 'unreachable'
          ? tr('بروكسي الخروج: غير متاح — الاتصال متوقف', 'Egress proxy: unreachable — connection refused')
          : `${tr('بروكسي الخروج', 'Egress proxy')} ${egressProxy.endpoint ?? ''}`;

  // #453: a tripped webhook breaker must be visible where the owner looks,
  // not only inside the CRM hub. Acknowledged alerts stay quiet here.
  const webhookAlertsActive = status?.webhookAlerts?.active ?? 0;
  const webhookAlertsLabel = webhookAlertsActive > 0
    ? tr(`${webhookAlertsActive} تنبيه ويب هوك يحتاج انتباهًا`, `${webhookAlertsActive} webhook alert(s) need attention`)
    : '';

  const sidebarFooterItems: SidebarItem[] = [
    ...(webhookAlertsActive > 0 ? [{
      id: 'webhook-alerts',
      label: tr('تنبيهات الويب هوك', 'Webhook Alerts'),
      ariaLabel: webhookAlertsLabel,
      icon: <Webhook size={17} />,
      trailing: (
        <StatusDot
          variant="neutral"
          label={webhookAlertsLabel}
          isPulsing
        />
      ),
      onClick: () => guardNavigation(openCrm),
    }] : []),
    ...(egressProxy?.configured ? [{
      id: 'egress-proxy',
      label: tr('بروكسي الخروج', 'Egress Proxy'),
      ariaLabel: tr('حالة بروكسي الخروج', 'Egress proxy status'),
      icon: <Smartphone size={17} />,
      trailing: (
        <StatusDot
          variant={egressProxy.state === 'reachable' ? 'success' : 'neutral'}
          label={egressProxyLabel}
          isPulsing={egressProxy.state === 'unknown'}
        />
      ),
      onClick: () => setIsPairingOpen(true),
    }] : []),
    ...(metaHealth ? [{
      id: 'meta-health',
      label: tr('صحة رقم Meta', 'Meta Number Health'),
      ariaLabel: tr('صحة رقم Meta', 'Meta number health'),
      icon: <Smartphone size={17} />,
      trailing: (
        <StatusDot
          variant={metaHealthVariant}
          label={metaHealthLabel}
          isPulsing={metaHealth.state === 'pending'}
        />
      ),
      onClick: () => setIsPairingOpen(true),
    }] : []),
    {
      id: 'device',
      label: tr('الجهاز المرتبط', 'Linked Device'),
      ariaLabel: tr('إدارة الجهاز المرتبط', 'Linked device'),
      icon: <Smartphone size={17} />,
      trailing: (
        <StatusDot
          variant={status?.state === 'connected' && !transportMute ? 'success' : 'neutral'}
          label={deviceStatusLabel}
          isPulsing={status?.state === 'connecting' || transportMute}
        />
      ),
      onClick: () => setIsPairingOpen(true),
    },
    {
      id: 'settings',
      label: tr('الإعدادات', 'Settings'),
      ariaLabel: tr('الإعدادات', 'Settings'),
      icon: <Settings2 size={17} />,
      active: page === 'settings',
      onClick: openSettings,
    },
  ];

  const topbarActions = (
    <>
      <fieldset className="wa-language-switch" style={{ minInlineSize: 0, margin: 0 }} aria-label={tr('لغة الواجهة', 'Interface language')}>
        <button type="button" aria-pressed={language === 'ar'} className={language === 'ar' ? 'is-active' : ''} onClick={() => setLanguage('ar')}>عربي</button>
        <button type="button" aria-pressed={language === 'en'} className={language === 'en' ? 'is-active' : ''} onClick={() => setLanguage('en')}>EN</button>
      </fieldset>
      <button type="button" className={'wa-connection ' + (status?.state === 'connected' && !transportMute ? 'is-connected' : 'is-disconnected')} onClick={() => setIsPairingOpen(true)} aria-label={tr('حالة ربط واتساب', 'WhatsApp connection status')}>
        {status?.state === 'connected' && !transportMute ? <Wifi size={16} /> : <WifiOff size={16} />}
        <span>{status?.state === 'connected' && transportMute ? tr('متصل لكن صامت', 'Connected but silent') : status?.state === 'connected' ? tr('متصل', 'Connected') : status?.state === 'connecting' ? tr('جارٍ الاتصال', 'Connecting') : tr('ربط واتساب', 'Link WhatsApp')}</span>
      </button>
      {ownerAccess.required && (
        <>
          <span className="wa-header-separator" aria-hidden="true" />
          {signOutError && <span role="alert" className="wa-signout-error">{tr('تعذّر تسجيل الخروج', 'Could not sign out')}</span>}
          <OwnerSignOutButton onSignOut={handleSignOut} pending={signingOut} />
        </>
      )}
      {page === 'chats' && (
        <button type="button" className="wa-header-agent-trigger" onClick={toggleInspector} aria-controls="wa-agent-panel" aria-expanded={inspectorVisible} aria-label={(inspectorVisible ? tr('طي المساعد', 'Hide assistant') : tr('عرض المساعد', 'Show assistant')) + (pendingDraftChatIds.length > 0 ? ' ' + pendingDraftChatIds.length : '')}>
          <span aria-hidden="true" style={{ display: 'contents' }}><PanelRight size={17} /></span>
          <span>{inspectorVisible ? tr('طي المساعد', 'Hide assistant') : tr('عرض المساعد', 'Show assistant')}</span>
          {pendingDraftChatIds.length > 0 && <span className="saas-nav-badge wa-count">{pendingDraftChatIds.length}</span>}
        </button>
      )}
    </>
  );

  return (
    <AppShell
      direction={direction}
      pageTitle={pageTitles[page]}
      sidebarGroups={sidebarGroups}
      sidebarFooterItems={sidebarFooterItems}
      topbarActions={topbarActions}
    >
      {page === 'settings' ? (
        <Suspense fallback={null}><LazyPersonaSettingsPage initialPersona={persona} personaConfigured={personaConfigured} connectionState={status?.state} error={personaLoadFailed} onRetry={() => { setPersonaLoadFailed(false); void loadInitialData(); }} onClose={closeSettings} onOpenKnowledge={openBrain} onOpenConnection={() => setIsPairingOpen(true)} onSettingsNavigate={recordSettingsPath} registerLeaveGuard={registerLeaveGuard} onPatchApplied={(updated) => { setPersona(updated); setPersonaConfigured(true); }} onSave={handleSavePersona} /></Suspense>
      ) : page === 'brain' ? (
        <Suspense fallback={null}><LazyBrandBrainPage onClose={closeBrain} /></Suspense>
      ) : page === 'broadcast' ? (
        <Suspense fallback={null}><LazyBroadcastPage onClose={closeBroadcast} /></Suspense>
      ) : page === 'status' ? (
        <Suspense fallback={null}><LazyStatusPage onClose={closeStatus} /></Suspense>
      ) : page === 'team' ? (
        <Suspense fallback={null}><LazyTeamCoordinatorPage onClose={closeTeam} /></Suspense>
      ) : page === 'crm' ? (
        <Suspense fallback={null}><LazyCrmHubPage onClose={closeCrm} /></Suspense>
      ) : page === 'agenda' ? (
        <Suspense fallback={null}><LazyAgendaPage onClose={closeAgenda} initialContactId={agendaContactId} /></Suspense>
      ) : page === 'integrations' ? (
        <Suspense fallback={null}><LazyIntegrationsPage onClose={closeIntegrations} /></Suspense>
      ) : (
      <>
        {securityAlert && (
          <div className="wa-sync-banner is-error" role="alert">
            <span>
              {tr(
                `تنبيه أمني: تم رصد محاولة تلاعب (${securityAlert.categories.join('، ') || 'Prompt Injection'}) — تم تحويل المحادثة تلقائياً إلى الوضع البشري.`,
                `Security Alert: Manipulation attempt detected (${securityAlert.categories.join(', ') || 'Prompt Injection'}) — chat switched to Human mode.`
              )}
            </span>
            <button type="button" className="wa-sync-retry" onClick={() => { setSelectedChatId(securityAlert.chatId); setMobileView('chat'); setSecurityAlert(null); }}>
              {tr('فتح المحادثة', 'Open Chat')}
            </button>
            <button type="button" className="wa-sync-retry" onClick={() => setSecurityAlert(null)}>
              {tr('إغلاق', 'Dismiss')}
            </button>
          </div>
        )}
        {syncHealth !== 'live' && syncHealth !== 'loading' && (
          <div className={'wa-sync-banner is-' + syncHealth}>
            <output>
                {syncHealth === 'unauthenticated'
                ? tr('انتهت جلسة الوصول. سجّل الدخول مجددًا لتحديث البيانات.', 'Owner session expired. Sign in again to refresh data.')
                : syncHealth === 'error'
                  ? tr('تعذّر تحميل البيانات من الخادم.', 'Could not load data from the server.')
                  : tr('تظهر آخر بيانات معروفة؛ التحديث المباشر متعذّر حاليًا.', 'Showing last known data; live updates are unavailable.')}
            </output>
              {syncHealth !== 'unauthenticated' && (
              <button type="button" className="wa-sync-retry" onClick={handleSyncRetry}>{tr('إعادة المحاولة', 'Retry')}</button>
              )}
          </div>
          )}
      <div className={'wa-workspace ' + (mobileView === 'list' ? 'is-list-view' : 'is-chat-view') + (!inspectorExpanded ? ' is-inspector-collapsed' : '')}>
        <ChatList chats={chats} selectedChatId={selectedChatId} pendingDraftChatIds={pendingDraftChatIds} onSelectChat={selectChat} />
        <ChatThread key={selectedChatId || 'empty'} chat={selectedChat} messages={messages} pendingDraftCount={pendingDraftChatIds.filter(id => id === selectedChatId).length} reactionsEnabled={featureEnabled(capabilityRows, 'feature:reactions', true)} interactiveEnabled={featureEnabled(capabilityRows, 'owner:interactive-send', false)} pollEnabled={featureEnabled(capabilityRows, 'owner:poll-send', false)} locationContactEnabled={featureEnabled(capabilityRows, 'owner:location-contact-send', false)} liveLocationEnabled={featureEnabled(capabilityRows, 'owner:live-location-send', false)} onSendMessage={handleSendMessage} onRetrySendIntent={handleRetrySendIntent} onSendReaction={handleSendReaction} onChangeMode={handleChangeMode} onChangeGroupPolicy={handleChangeGroupPolicy} onChangeStatus={handleChangeStatus} onChangeAssignee={handleChangeAssignee} onBack={() => setMobileView('list')} onOpenInspector={() => openInspector('assistant')} onBookAppointment={openAgendaForContact} onDeleteChat={handleDeleteChat} onClearMessages={handleClearChatMessages} />
        <aside id="wa-agent-panel" className={'wa-agent-shell ' + (inspectorOpen ? 'is-open' : '')} aria-label={tr('لوحة المساعد الذكي', 'AI assistant panel')} aria-hidden={!inspectorVisible} inert={!inspectorVisible}>
          <button type="button" className="wa-inspector-close wa-icon-button" onClick={() => { closeInspector(); document.querySelector<HTMLButtonElement>('.wa-header-agent-trigger')?.focus(); }} aria-label={tr('إغلاق لوحة المساعد', 'Close assistant panel')}><X size={20} /></button>
          <ModeratorDrawer key={(selectedChatId || 'none') + inspectorView} view={inspectorView} assistantTab={assistantTab} onAssistantTabChange={setAssistantTab} drafts={drafts} latestThought={latestThought} persona={persona} selectedChatId={selectedChatId} selectedChatMode={selectedChat?.agentMode} onSelectChat={selectChat} onApproveDraft={handleApproveDraft} onRejectDraft={handleRejectDraft} contacts={draftContacts} />
        </aside>
        {inspectorOpen && <button type="button" className="wa-scrim" onClick={closeInspector} aria-label={tr('إغلاق لوحة المساعد', 'Close assistant panel')} />}
      </div>
      </>
      )}
      <PairingModal isOpen={isPairingOpen} status={status} onClose={() => setIsPairingOpen(false)} onConnect={handleConnect} onDisconnect={handleDisconnect} />
    </AppShell>
  );
}


