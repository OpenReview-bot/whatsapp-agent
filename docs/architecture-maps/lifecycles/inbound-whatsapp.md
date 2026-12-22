# Request Lifecycle: Inbound WhatsApp Message to Reply / Draft

> **File:** `docs/architecture-maps/lifecycles/inbound-whatsapp.md`  
> **Source:** [`src/index.ts`](../../../src/index.ts#L853), [`src/transport/whatsapp-socket.ts`](../../../src/transport/whatsapp-socket.ts#L274), [`src/server/meta-cloud-routes.ts`](../../../src/server/meta-cloud-routes.ts#L16), [`src/domain/inbound-job-ledger.ts`](../../../src/domain/inbound-job-ledger.ts#L229), [`src/domain/burst-accumulator.ts`](../../../src/domain/burst-accumulator.ts#L40), [`src/agent/turn-coordinator.ts`](../../../src/agent/turn-coordinator.ts#L35), [`src/ai/moderator-agent.ts`](../../../src/ai/moderator-agent.ts#L195), [`src/domain/send-intent-service.ts`](../../../src/domain/send-intent-service.ts#L121)

---

## 1. Overview & Invariants

Every incoming customer message passes through strict ingestion, deduplication, burst accumulation, security screening, and policy gates before an automated reply or human review draft is emitted:
1. **At-Most-Once Admission (`FL-051`)**: All inbound messages pass through `InboundJobLedger.tryAdmitJob()` (`src/domain/inbound-job-ledger.ts:225`) backed by SQLite `inbound_jobs`. Duplicate message IDs across network retries are dropped immediately.
2. **Burst Accumulation**: Messages arriving in rapid succession are accumulated by `BurstAccumulator` (`src/domain/burst-accumulator.ts:25`) over a configurable window (default 2000ms) into a coherent multi-message turn.
3. **Staff vs. Customer Isolation (`FL-066`)**: Messages from numbers registered in `team_roster` are trapped by `CeoCommandHandler` (`src/agent/team-coordinator/executive/ceo-command-handler.ts:130`) and never reach customer sales/lead pipelines.
4. **Fail-Closed Intent Evaluation (`FL-068`)**: Ambiguous, novel, or low-confidence intents fail closed to human review drafts rather than speculative autopilot replies.
5. **Deterministic Commercial Claim Verification (`FL-062`)**: Outbound prices, discounts, and SKU claims are strictly validated against `CatalogStore` (`src/sales/catalog-store.ts:112`) before sending.

---

## 2. Sequence Diagram

```mermaid
sequenceDiagram
  autonumber
  participant Customer as "Customer Device"
  participant Transport as "Transport (Baileys / Meta Cloud)"
  participant Ingest as "App Bootstrap (index.ts:220)"
  participant Ledger as "InboundJobLedger (inbound-job-ledger.ts:225)"
  participant Burst as "BurstAccumulator (burst-accumulator.ts:25)"
  participant CRM as "CRM Inbound (inbound-automations.ts:22)"
  participant Coord as "TurnCoordinator (turn-coordinator.ts:68)"
  participant Executive as "CeoCommandHandler (ceo-command-handler.ts:124)"
  participant AI as "ModeratorAgent (moderator-agent.ts:118)"
  participant Catalog as "CatalogStore (catalog-store.ts:112)"
  participant Memory as "MemoryStore (db.ts:130)"
  participant SendService as "SendIntentService (send-intent-service.ts:42)"
  participant SSE as "SSEBroadcaster (sse.ts:47)"

  Customer->>Transport: "Inbound message bubble"
  alt Baileys WebSocket transport
    Transport->>Ingest: "socket.ev.on('messages.upsert') (whatsapp-socket.ts:241)"
  else Meta Cloud API webhook
    Transport->>Ingest: "POST /webhooks/meta (meta-cloud-routes.ts:32)"
  end

  Note over Ingest: Normalize raw payload into ChatMessage (whatsapp-socket.ts:312)<br/>Check group gating: mentions_only|never|always (FL-069, index.ts:220)

  Ingest->>Ledger: "tryAdmitJob(job) (inbound-job-ledger.ts:225)"
  alt Duplicate job ID or already admitted
    Ledger-->>Ingest: "null (Already processed / in-flight)"
    Note over Ingest: Drop duplicate; do not re-process
  else First admission
    Ledger-->>Ingest: "Admitted InboundJob"
    Ingest->>Memory: "saveMessage(chatMessage)"
    Ingest->>SSE: "broadcast('new_message', chatMessage)"

    Ingest->>Burst: "push(chatMessage) (burst-accumulator.ts:32)"
    Note over Burst: Wait for quiet window (default 2000ms)<br/>Coalesce multiple customer bubbles into one burst
    Burst->>Ingest: "onBurst(chatId, messages) (index.ts:321)"

    Ingest->>CRM: "runInboundAutomations(chatId, messages) (inbound-automations.ts:22)"
    Note over CRM: Tag customer, update CRM stage, trigger configured webhooks

    Ingest->>Coord: "handleTurn(chatId, messages) (turn-coordinator.ts:68)"

    Coord->>Executive: "tryHandle(latestMessage) (ceo-command-handler.ts:130)"
    alt Sender is CEO or Team Roster Member (FL-066)
      Executive-->>Coord: "ExecutiveDecision (staffTurn or CEO command reply)"
      Note over Coord: Isolated from sales; handle executive flow
    else Sender is Customer
      Executive-->>Coord: "null"

      Coord->>SSE: "broadcast('agent_thought', { chatId, stage: 'moderating' })"

      Coord->>AI: "processInboundMessage(messages, context) (moderator-agent.ts:118)"
      Note over AI: 1. Scrub credentials (credential-scrubber.ts)<br/>2. Prompt injection scanner (moderator-agent.ts:130)<br/>3. Execute ModelOrchestrator fallback (model-orchestrator.ts:71)<br/>4. Canonical decision parsing (parseModeratorDecision, FL-061)
      AI-->>Coord: "ModeratorDecision: { action: 'reply'|'draft', replyText, confidence, intent }"

      opt Decision produces replyText
        Coord->>Catalog: "verifyCommercialClaims(replyText) (catalog-store.ts:112)"
        alt Unverified price / ungrounded claim (FL-062)
          Catalog-->>Coord: "{ verified: false, violations: [...] }"
          Note over Coord: Downgrade action to 'draft' for owner review
          Coord->>SSE: "broadcast('security_alert', { rule: 'commercial_claim_drift' })"
        else Claims verified or no commercial assertions
          Catalog-->>Coord: "{ verified: true }"
        end
      end

      alt Chat in Autopilot mode & Action = 'reply' & High Confidence
        Coord->>SendService: "createTextBatch(splitBubbles) (send-intent-service.ts:246)"
        Note over SendService: Atomically insert send_intents in SQLite<br/>Dispatch bubbles in strict order
        SendService->>Transport: "sendText(destination, bubble)"
        Transport-->>Customer: "Deliver reply bubble"
        Coord->>Ledger: "completeJob(jobId, 'replied')"
      else Chat in Review mode OR Low Confidence OR Action = 'draft'
        Coord->>Memory: "saveDraft(chatId, draftText, reasoning) (db.ts:165)"
        Coord->>SSE: "broadcast('new_draft', savedDraft)"
        Coord->>Ledger: "completeJob(jobId, 'drafted')"
      end
    end
  end
```

---

## 3. Inbound Turn Pipeline Decision Matrix

| Condition | Action Taken | Outbound Impact | Citation |
|---|---|---|---|
| Sender in `team_roster` | Routed to `CeoCommandHandler` | Zero customer pipeline mutation | [`ceo-command-handler.ts:130`](../../../src/agent/team-coordinator/executive/ceo-command-handler.ts#L229) |
| Prompt injection detected | Log security alert & suppress reply | Silent drop / owner alert | [`moderator-agent.ts:530`](../../../src/ai/moderator-agent.ts#L530) |
| Commercial claim unverified | Force downgrade to review draft | No ungrounded pricing sent | [`commercial-claims.ts:256`](../../../src/domain/commercial-claims.ts#L256) |
| Confidence below the effective threshold, `max(policy.minConfidence, persona.minConfidence)` (0.8 with the defaults: policy 0.75, persona 0.8) | Held for review (`low_confidence`) | Human moderator must approve | [`permission-engine.ts:81`](../../../src/domain/permission-engine.ts#L81) |
| Intent matches no rule | Policy default as a ceiling (`no_matching_rule`); a handoff becomes an owner draft (#317) | Held unless the default allows a send | [`permission-engine.ts:94`](../../../src/domain/permission-engine.ts#L94) |
| Confidence < 0.55, or the moderator chose `human` | Records a knowledge gap only; it does not downgrade the decision by itself | Owner sees the gap in the intelligence view | [`moderator-agent.ts:1595`](../../../src/ai/moderator-agent.ts#L1595) |
| Autopilot mode active & confidence at or above the effective threshold | Atomic `createTextBatch` $\rightarrow$ dispatch | Split bubbles sent to customer | [`send-intent-service.ts:246`](../../../src/domain/send-intent-service.ts#L410) |
