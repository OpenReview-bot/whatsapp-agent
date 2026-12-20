# Request Lifecycle: SSE Event Flow to React Cockpit

> **File:** `docs/architecture-maps/lifecycles/sse-cockpit.md`  
> **Source:** [`src/server/sse.ts`](../../../src/server/sse.ts#L71), [`src/server/api.ts`](../../../src/server/api.ts#L310), [`ui/src/components/DashboardCockpit.tsx`](../../../ui/src/components/DashboardCockpit.tsx#L135)

---

## 1. Overview & Invariants

The React Cockpit (`ui/`) maintains live, bidirectional-free synchronization with the backend via Server-Sent Events (SSE):
1. **Bounded Queue & Anti-Slowloris (`WA-019`)**: Each stream subscriber has a bounded queue (`DEFAULT_MAX_QUEUED_PER_CLIENT = 256`, [`src/server/sse.ts:69`](../../../src/server/sse.ts#L69)). If a client falls behind, it is disconnected with reason `'overflow'` rather than leaking server memory.
2. **Cap on Concurrent Streams**: Max 50 concurrent SSE streams (`DEFAULT_MAX_CLIENTS = 50`, [`src/server/sse.ts:68`](../../../src/server/sse.ts#L68)). Excess requests receive HTTP 503 (`api.ts:2466`).
3. **Serialized Stream Writes**: Writes are strictly serialized per subscriber via an async drain loop ([`src/server/sse.ts:145`](../../../src/server/sse.ts#L145)).
4. **Resilient Reconnection & Snapshot Resync**: On connection drop (`error` event), the UI marks the stream dropped and executes `loadInitialData()` upon reconnection (`DashboardCockpit.tsx:280`) to guarantee zero missed state.

---

## 2. Sequence Diagram

```mermaid
sequenceDiagram
  autonumber
  participant Backend as "Subsystems (TurnCoordinator / Transport / Ledger)"
  participant SSE as "SSEBroadcaster (sse.ts:47)"
  participant Route as "GET /api/events (api.ts:1386)"
  participant Browser as "EventSource (DashboardCockpit.tsx:368)"
  participant State as "Cockpit State (DashboardCockpit.tsx:120)"

  Browser->>Route: "GET /api/events (HTTP SSE handshake)"
  Route->>SSE: "check streamClientCount < maxClients (api.ts:1388)"
  alt Capacity exceeded (>= 50 clients)
    SSE-->>Route: "Full"
    Route-->>Browser: "HTTP 503 Too many SSE clients connected"
  else Stream accepted
    Route->>SSE: "subscribeStream(writer, { onDisconnect }) (api.ts:1412)"
    SSE-->>Route: "unsubscribe callback"
    Route-->>Browser: "HTTP 200 text/event-stream"
    Route->>Browser: "event: 'connected'\ndata: { timestamp }"
    Browser->>State: "syncRef.current.noteStreamOpen() (DashboardCockpit.tsx:387)"

    loop Heartbeat ping
      Route->>Browser: "event: 'ping'\ndata: { timestamp } (every 5000ms)"
    end

    par Autonomous Inbound Processing
      Backend->>SSE: "broadcast('agent_thought', { chatId, thought, stage }) (turn-coordinator.ts:102)"
      SSE->>Route: "serialize write to subscriber queue (sse.ts:118)"
      Route->>Browser: "event: 'agent_thought'\ndata: { chatId, thought, stage }"
      Browser->>State: "setAgentThoughts(thoughts => append) (DashboardCockpit.tsx:422)"
    and Draft Generation
      Backend->>SSE: "broadcast('new_draft', draft) (turn-coordinator.ts:121)"
      SSE->>Route: "serialize write (sse.ts:118)"
      Route->>Browser: "event: 'new_draft'\ndata: draft"
      Browser->>State: "setDrafts(drafts => [draft, ...drafts]) (DashboardCockpit.tsx:430)"
    and Transport State Transition
      Backend->>SSE: "broadcast('state_change', { state: 'connected' }) (whatsapp-socket.ts:241)"
      SSE->>Route: "serialize write (sse.ts:118)"
      Route->>Browser: "event: 'state_change'\ndata: { state, connectedUser }"
      Browser->>State: "setStatus(status => ({ ...status, state })) (DashboardCockpit.tsx:370)"
    and Inbound Message
      Backend->>SSE: "broadcast('new_message', chatMessage) (index.ts:248)"
      SSE->>Route: "serialize write (sse.ts:118)"
      Route->>Browser: "event: 'new_message'\ndata: chatMessage"
      Browser->>State: "setMessages(msgs => [...msgs, msg]) (DashboardCockpit.tsx:398)"
    and Delivery Receipt
      Backend->>SSE: "broadcast('message_status', { chatId, messageId, status }) (send-ledger.ts:753)"
      SSE->>Route: "serialize write (sse.ts:118)"
      Route->>Browser: "event: 'message_status'\ndata: { chatId, messageId, status }"
      Browser->>State: "update message.status in state (DashboardCockpit.tsx:415)"
    and Security Threat Detected
      Backend->>SSE: "broadcast('security_alert', alertPayload) (index.ts:340)"
      SSE->>Route: "serialize write (sse.ts:118)"
      Route->>Browser: "event: 'security_alert'\ndata: alertPayload"
      Browser->>State: "render security notification banner (DashboardCockpit.tsx:445)"
    end

    opt Client buffer slow (queue >= 256)
      SSE->>SSE: "disconnectStream(sub, 'overflow') (sse.ts:111)"
      SSE->>Route: "onDisconnect('overflow')"
      Route->>Browser: "Close stream connection"
      Browser->>State: "noteStreamDrop() -> scheduleResync() (DashboardCockpit.tsx:392)"
      Browser->>Route: "Reconnect EventSource & fetch /api/chats, /api/drafts"
    end
  end
```

---

## 3. SSE Event Type Catalog

| Event Name | Source Origin | Typical Payload | UI Consumer | Citation |
|---|---|---|---|---|
| `state_change` | WhatsApp Socket | `{ state, connectedUser, qrDataUrl }` | Header connection indicator & QR modal | [`src/server/sse.ts:2`](../../../src/server/sse.ts#L10) |
| `new_message` | Inbound Router | `ChatMessage` object | Message pane & conversation list order | [`src/server/sse.ts:3`](../../../src/server/sse.ts#L11) |
| `message_status` | Receipt Processor | `{ chatId, messageId, status }` | Blue checkmarks / clock icon | [`src/server/sse.ts:4`](../../../src/server/sse.ts#L12) |
| `send_intent` | SendIntentService | `SendIntent` state update | Outbound queue badge & retry UI | [`src/server/sse.ts:7`](../../../src/server/sse.ts#L16) |
| `agent_thought` | TurnCoordinator | `{ chatId, thought, stage, latencyMs }` | Live "Thinking..." inspector drawer | [`src/server/sse.ts:8`](../../../src/server/sse.ts#L17) |
| `new_draft` | TurnCoordinator | `DraftMessage` record | Review cockpit pending drafts table | [`src/server/sse.ts:9`](../../../src/server/sse.ts#L18) |
| `draft_updated` | Human Moderator | `{ draftId, status: 'approved'|'rejected' }` | Remove or update item in draft tray | [`src/server/sse.ts:10`](../../../src/server/sse.ts#L19) |
| `chat_updated` | MemoryStore | `{ chatId, tags, priority, agentMode }` | Chat list badge updates | [`src/server/sse.ts:11`](../../../src/server/sse.ts#L20) |
| `message_reaction` | Transport / Agent | `{ chatId, messageId, emoji }` | Inline reaction pill beneath bubble | [`src/server/sse.ts:12`](../../../src/server/sse.ts#L21) |
| `dossier_updated` | ContactDossierStore | `ContactDossier` profile | Contact info drawer / customer card | [`src/server/sse.ts:13`](../../../src/server/sse.ts#L23) |
| `broadcast_updated` | BroadcastOrchestrator | `BroadcastCampaignSummary` | Marketing campaign progress bar | [`src/server/sse.ts:17`](../../../src/server/sse.ts#L27) |
| `security_alert` | Security Invariant Guard | `{ chatId, rule, severity, timestamp }` | High-priority warning toast | [`src/server/sse.ts:19`](../../../src/server/sse.ts#L32) |
