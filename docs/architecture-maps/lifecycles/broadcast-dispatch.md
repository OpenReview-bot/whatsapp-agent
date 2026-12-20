# Request Lifecycle: Broadcast Dispatch Flow

> **File:** `docs/architecture-maps/lifecycles/broadcast-dispatch.md`  
> **Source:** [`src/agent/broadcast-orchestrator.ts`](../../../src/agent/broadcast-orchestrator.ts#L105), [`src/agent/broadcast-composer.ts`](../../../src/agent/broadcast-composer.ts#L14), [`src/domain/broadcast-store.ts`](../../../src/domain/broadcast-store.ts#L274)

---

## 1. Overview & Invariants

The **Broadcast Orchestrator** manages targeted outbound customer marketing campaigns with anti-spam pacing, opt-out compliance, and multi-transport routing:
1. **Human Preview-Before-Send (`WA-011`)**: Campaigns default to `preview_approve` mode; all recipient messages are drafted first and require explicit approval before dispatch ([`broadcast-orchestrator.ts:108`](../../../src/agent/broadcast-orchestrator.ts#L271)).
2. **Opt-Out Compliance**: Inbound messages matching `OPT_OUT_PATTERN` (`stop`, `unsubscribe`, `إلغاء الاشتراك`) immediately flag the contact as unsubscribed and prevent future dispatches ([`broadcast-orchestrator.ts:21`](../../../src/agent/broadcast-orchestrator.ts#L49)).
3. **Pacing & Quiet Hours**: Randomized delays (`minDelayMs: 2500`, `maxDelayMs: 6500` defaults) and per-campaign quiet-hours protection prevent account flagging on WhatsApp ([`broadcast-orchestrator.ts:280`](../../../src/agent/broadcast-orchestrator.ts#L280)).
4. **Meta Cloud 24-Hour Service Window**: If using Meta Cloud API outside the 24-hour customer service window, dispatches are strictly gated behind pre-approved WhatsApp message templates ([`broadcast-orchestrator.ts:741`](../../../src/agent/broadcast-orchestrator.ts#L741)).

---

## 2. Sequence Diagram

```mermaid
sequenceDiagram
  autonumber
  participant UI as "React Cockpit (BroadcastPage.tsx:40)"
  participant API as "REST API (api.ts:1210)"
  participant Orch as "BroadcastOrchestrator (broadcast-orchestrator.ts:70)"
  participant Comp as "BroadcastComposer (broadcast-composer.ts:30)"
  participant Store as "BroadcastStore (broadcast-store.ts:40)"
  participant Trans as "Transport (Baileys / Meta Cloud)"
  participant SSE as "SSEBroadcaster (sse.ts:47)"

  UI->>API: "POST /api/broadcasts/preview\n{ filter, audiencePrompt }"
  API->>Orch: "previewAudience(filter, prompt) (broadcast-orchestrator.ts:80)"
  Orch->>Store: "listEligibleContacts(filter) (broadcast-store.ts:110)"
  Store-->>Orch: "eligibleContacts: EligibleContact[]"
  Orch-->>API: "{ count: 42, sample: [...] }"
  API-->>UI: "HTTP 200 { count: 42, sample }"

  UI->>API: "POST /api/broadcasts\n{ name, goal, richContent, pacing }"
  API->>Orch: "createCampaign(input) (broadcast-orchestrator.ts:97)"
  Orch->>Store: "insertCampaign(campaignRecord) (broadcast-store.ts:65)"

  loop For each eligible contact
    Orch->>Comp: "composePersonalizedMessage(contact, goal, richContent) (broadcast-composer.ts:40)"
    Comp-->>Orch: "{ text: 'مرحباً أحمد...', mediaUrl, variables }"
    Orch->>Store: "insertRecipient(recipientRecord, status='draft') (broadcast-store.ts:85)"
  end

  Orch->>SSE: "broadcast('broadcast_updated', campaignSummary)"
  Orch-->>API: "{ campaignId, totalRecipients: 42, status: 'draft' }"
  API-->>UI: "HTTP 201 Created"

  Note over UI: Operator reviews drafted messages in UI table

  UI->>API: "POST /api/broadcasts/:id/approve"
  API->>Orch: "approveCampaign(campaignId) (broadcast-orchestrator.ts:212)"
  Orch->>Store: "approveAllDraftRecipients(campaignId) (broadcast-store.ts:140)"
  Orch->>Store: "updateCampaignStatus(campaignId, 'approved') (broadcast-store.ts:148)"
  Orch->>Orch: "launchDispatch(campaignId) (broadcast-orchestrator.ts:264)"
  Orch-->>API: "CampaignSummary"
  API-->>UI: "HTTP 200 { status: 'approved' }"

  Note over Orch: Background async dispatch loop (dispatchCampaign, L284)
  Orch->>Store: "updateCampaignStatus(campaignId, 'running')"
  Orch->>SSE: "broadcast('broadcast_updated', runningSummary)"

  loop For each approved recipient
    Orch->>Orch: "isWithinQuietHours(pacing, now) (broadcast-orchestrator.ts:58)"
    opt Inside Quiet Hours (e.g. 22:00 - 08:00)
      Note over Orch: Sleep until quiet hours expire
    end

    Orch->>Store: "isOptedOut(recipient.chatId) (broadcast-store.ts:180)"
    alt Contact opted out
      Orch->>Store: "updateRecipientStatus(id, 'skipped', { reason: 'opted_out' })"
    else Eligible to send
      Orch->>Trans: "sendToRecipient(recipient, transport) (broadcast-orchestrator.ts:437)"
      alt Baileys transport
        Trans->>Trans: "whatsappClient.sendMessage(chatId, text, media)"
      else Meta Cloud API
        opt Outside 24h window
          Note over Trans: Must use approved template (L741)
          Trans->>Trans: "metaClient.sendTemplate(to, templateName, components)"
        end
      end
      Trans-->>Orch: "{ messageId: '...' }"
      Orch->>Store: "updateRecipientStatus(id, 'sent', { messageId }) (broadcast-store.ts:195)"
      Orch->>SSE: "broadcast('broadcast_recipient_updated', recipient)"

      Note over Orch: Pacing jitter sleep (e.g. 4000ms - 12000ms)
    end
  end

  Orch->>Store: "updateCampaignStatus(campaignId, 'completed')"
  Orch->>SSE: "broadcast('broadcast_updated', completedSummary)"
```

---

## 3. Broadcast SQLite Tables

| Table Name | Responsibility | Key Columns | Citation |
|---|---|---|---|
| `broadcast_campaigns` | Campaign metadata, pacing rules, goal, status | `id, name, goal, transport, approval_mode, status, pacing_json, created_at` | [`broadcast-store.ts:50`](../../../src/domain/broadcast-store.ts#L281) |
| `broadcast_recipients` | Recipient message drafts, personalized text, delivery status | `id, campaign_id, chat_id, message_text, media_url, status, sent_at, error` | [`broadcast-store.ts:72`](../../../src/domain/broadcast-store.ts#L302) |
| `broadcast_opt_outs` | Global suppression list for unsubscribed contacts | `chat_id, opted_out_at, reason, source_campaign_id` | [`broadcast-store.ts:95`](../../../src/domain/broadcast-store.ts#L330) |
