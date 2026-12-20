# Request Lifecycle: Outbound Send Ledger State Machine

> **File:** `docs/architecture-maps/lifecycles/outbound-send-ledger.md`  
> **Source:** [`src/domain/send-intent-service.ts`](../../../src/domain/send-intent-service.ts#L121), [`src/domain/send-ledger.ts`](../../../src/domain/send-ledger.ts#L314), [`src/domain/rate-limiter.ts`](../../../src/domain/rate-limiter.ts#L6), [`src/domain/message-splitter.ts`](../../../src/domain/message-splitter.ts#L128)

---

## 1. Overview & Invariants

All outbound communication (autonomous replies, human operator drafts, CEO follow-ups, broadcast messages, reactions, stickers, and voice notes) is strictly governed by the **Send Ledger State Machine** and **SendIntentService**:
1. **Idempotency & Pre-Commit (`WA-015`)**: All message bubbles from a split reply commit atomically into SQLite `send_intents` as a batch before the first transport call ([`src/domain/send-intent-service.ts:410`](../../../src/domain/send-intent-service.ts#L410)).
2. **Predecessor Ordering Gate**: Part $N$ of a batch cannot dispatch until Part $N-1$ enters an accepted state (`accepted`, `delivered`, or `read`). If predecessor fails, remainder fails ([`src/domain/send-intent-service.ts:475`](../../../src/domain/send-intent-service.ts#L475)).
3. **Pre-Network Lease Fencing (`WA-004`)**: Before touching socket or HTTP transport, the worker verifies that its lease is valid. An expired lease immediately requeues without network I/O ([`src/domain/send-intent-service.ts:430`](../../../src/domain/send-intent-service.ts#L430)).
4. **State Machine (`WA-001`)**:
   `queued` $\rightarrow$ `attempting` $\rightarrow$ `accepted` $\rightarrow$ `delivered` $\rightarrow$ `read` (or `uncertain` on ambiguous transport disconnect, `failed` on hard rejection).

---

## 2. Sequence Diagram

```mermaid
sequenceDiagram
  autonumber
  participant Caller as "Caller (TurnCoordinator / UI / Broadcast)"
  participant Splitter as "MessageSplitter (message-splitter.ts:113)"
  participant Service as "SendIntentService (send-intent-service.ts:42)"
  participant Limiter as "HumanRateLimiter (rate-limiter.ts:10)"
  participant Ledger as "SendLedger (send-ledger.ts:241)"
  participant Transport as "Transport (Socket / MetaCloud)"
  participant SSE as "SSEBroadcaster (sse.ts:47)"

  Caller->>Splitter: "split(rawText)"
  Note over Splitter: Normalize whitespace & markers (message-splitter.ts:18)<br/>Enforce split invariant (message-splitter.ts:26)<br/>Slice into 1 to 3 bubbles
  Splitter-->>Caller: "bubbles: string[]"

  Caller->>Service: "createTextBatch(inputs) / sendText(input)"
  Note over Service: Verify autopilot mode if sourceKind='autopilot' (L217)<br/>Bind recipient to brand directory (L312)

  Service->>Ledger: "createTextBatch(capturedInputs) (send-ledger.ts:488)"
  Note over Ledger: Single atomic transaction (send-ledger.ts:494)<br/>Deduplicate via payloadHash (send-ledger.ts:500)<br/>Insert with state='queued'
  Ledger-->>Service: "Array<{ intent, created }>"

  loop For each bubble in batch
    Service->>Service: "dispatch(intent.id) (send-intent-service.ts:303)"

    Service->>Ledger: "batchPredecessor(id) (send-ledger.ts:514)"
    alt Predecessor not accepted yet
      Ledger-->>Service: "predecessor.state in ('queued', 'attempting')"
      Note over Service: Halt dispatch; wait for predecessor
    else Predecessor failed
      Service->>Ledger: "failQueued(id, 'predecessor_failed') (send-ledger.ts:522)"
      Service->>SSE: "broadcast('send_intent', failedIntent)"
    else Predecessor accepted/delivered/read or first bubble
      Service->>Limiter: "isDuplicate(chatId, text) & checkRateLimit(chatId)"
      alt Rate limit exceeded (20 msgs/min) or duplicate (<30s)
        Note over Service: outboundRefusal returned (send-intent-service.ts:462)
        Service->>Ledger: "failQueued(id, refusalReason)"
      else Allowed
        Service->>Ledger: "claim(id, workerId, leaseMs=30000) (send-ledger.ts:532)"
        Note over Ledger: State: queued -> attempting<br/>Record send_attempt row
        Ledger-->>Service: "{ intent, attempt }"
        Service->>SSE: "broadcast('send_intent', attemptingIntent)"

        Service->>Service: "fenceNetworkStart(id, attempt.id) (send-intent-service.ts:271)"
        Note over Service: Verify lease unexpired & verifyTeamDelivery

        alt Lease expired or team policy denied
          Service->>Ledger: "requeueFencedPreNetwork() or failAttempt()"
        else Fence passed
          Service->>Transport: "sendText(destination, text, options) (send-intent-service.ts:385)"
          alt Transport returns native messageId
            Transport-->>Service: "{ messageId: 'wamid.HBg...' }"
            Service->>Ledger: "accepted(id, attempt.id, messageId) (send-ledger.ts:615)"
            Note over Ledger: State: attempting -> accepted
            Service->>SSE: "broadcast('send_intent', acceptedIntent)"
            opt Source was draft
              Service->>Caller: "updateDraftStatus(sourceId, 'sent')"
            end
          else Explicit socket disconnect pre-network
            Service->>Ledger: "preSendFailure(retryAt) (send-ledger.ts:655)"
            Note over Ledger: Requeued with exponential jitter backoff
          else Ambiguous failure mid-network
            Service->>Ledger: "uncertain(id, attempt.id, reason) (send-ledger.ts:680)"
            Note over Ledger: State: attempting -> uncertain<br/>Never auto-retried to avoid double-send
            Service->>SSE: "broadcast('send_intent', uncertainIntent)"
          end
        end
      end
    end
  end

  opt Later WhatsApp receipt arrives
    Transport->>Ledger: "advanceReceipt(chatId, messageId, 'delivered'|'read') (send-ledger.ts:740)"
    Note over Ledger: State: accepted -> delivered -> read
    Ledger->>SSE: "broadcast('message_status', { messageId, status })"
  end
```

---

## 3. State Transition Matrix

| Current State | Trigger | Next State | Replay Eligible? | Citation |
|---|---|---|---|---|
| `queued` | Worker lease claimed | `attempting` | No (in-flight) | [`src/domain/send-ledger.ts:802`](../../../src/domain/send-ledger.ts#L802) |
| `queued` | Predecessor failed | `failed` | No | [`src/domain/send-intent-service.ts:487`](../../../src/domain/send-intent-service.ts#L487) |
| `queued` | Rate limit / duplicate / quiet hours | `failed` | No | [`src/domain/send-intent-service.ts:711`](../../../src/domain/send-intent-service.ts#L711) |
| `attempting` | Transport ACK with `messageId` | `accepted` | No (sent) | [`src/domain/send-ledger.ts:884`](../../../src/domain/send-ledger.ts#L884) |
| `attempting` | Verified pre-network socket drop | `queued` (re-attempt) | Yes (exponential jitter) | [`src/domain/send-ledger.ts:850`](../../../src/domain/send-ledger.ts#L850) |
| `attempting` | Ambiguous transport error | `uncertain` | Manual operator only | [`src/domain/send-ledger.ts:930`](../../../src/domain/send-ledger.ts#L930) |
| `accepted` | Inbound delivery receipt | `delivered` | Terminal | [`src/domain/send-ledger.ts:1055`](../../../src/domain/send-ledger.ts#L1055) |
| `delivered` | Inbound read receipt (blue tick) | `read` | Terminal | [`src/domain/send-ledger.ts:1055`](../../../src/domain/send-ledger.ts#L1055) |
