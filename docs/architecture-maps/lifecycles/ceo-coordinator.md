# Request Lifecycle: CEO Command & Team Coordinator Flow

> **File:** `docs/architecture-maps/lifecycles/ceo-coordinator.md`  
> **Source:** [`src/agent/team-coordinator/executive/ceo-command-handler.ts`](../../../src/agent/team-coordinator/executive/ceo-command-handler.ts#L229), [`src/agent/team-coordinator/executive/ceo-settings.ts`](../../../src/agent/team-coordinator/executive/ceo-settings.ts#L540), [`src/agent/team-coordinator/executive/conflict-mediator.ts`](../../../src/agent/team-coordinator/executive/conflict-mediator.ts#L66)

---

## 1. Overview & Invariants

The **Executive Team Coordinator** manages internal operations, CEO delegation commands, and staff communication while preserving strict boundary isolation from customer sales lanes:
1. **Roster & Staff Lane Isolation (`FL-066`)**: Any message from a phone number listed in `team_roster` is trapped by `CeoCommandHandler.tryHandle()` and never routes to public sales, CRM lead creation, or autopilot offer generation ([`ceo-command-handler.ts:261`](../../../src/agent/team-coordinator/executive/ceo-command-handler.ts#L261)).
2. **Cryptographic CEO Verification**: Verified CEO identity checks sender against `ceo_executive_settings` via `isVerifiedCeoSender()` ([`ceo-settings.ts:1209`](../../../src/agent/team-coordinator/executive/ceo-settings.ts#L1209)).
3. **Deterministic Conflict Resolution**: One-letter CEO replies (`"A"` or `"B"`) match open escalated conflicts and trigger instant resolution and staff notification ([`ceo-command-handler.ts:273`](../../../src/agent/team-coordinator/executive/ceo-command-handler.ts#L273)).
4. **Follow-Up Thread Tracking**: When the CEO delegates a task to an employee, the coordinator starts a tracked `ceo_followup_threads` record and monitors inbound replies from that staff member ([`ceo-settings.ts:1348`](../../../src/agent/team-coordinator/executive/ceo-settings.ts#L1348)).

---

## 2. Sequence Diagram

```mermaid
sequenceDiagram
  autonumber
  participant CEO as "CEO / Staff Sender"
  participant Ingress as "TurnCoordinator (turn-coordinator.ts:68)"
  participant Handler as "CeoCommandHandler (ceo-command-handler.ts:124)"
  participant Store as "CeoExecutiveSettingsStore (ceo-settings.ts:196)"
  participant LLM as "GeminiClient (gemini-client.ts:80)"
  participant Staff as "Target Staff Member"
  participant SSE as "SSEBroadcaster (sse.ts:47)"

  CEO->>Ingress: "Inbound Message: 'اسأل أحمد عن تقرير المبيعات'"
  Ingress->>Handler: "tryHandle(message) (ceo-command-handler.ts:130)"

  Handler->>Store: "isVerifiedCeoSender(message.sender) (ceo-settings.ts:210)"

  alt Sender is non-CEO Staff Member
    Store-->>Handler: "false (matched in team_roster)"
    Handler->>Handler: "handleStaffMessage(message) (ceo-command-handler.ts:290)"
    Note over Handler: Classify reply against active follow-up threads<br/>Update thread status ('reply_received')<br/>Notify CEO if urgent; suppress customer autopilot
    Handler-->>Ingress: "Decision: { action: 'ignore', intent: 'executive_staff_message' }"
  else Sender is Verified CEO
    Store-->>Handler: "true"

    opt Message is single choice ('A' or 'B')
      Handler->>Store: "listConflicts(10) (ceo-command-handler.ts:137)"
      alt Open conflict in 'escalated_to_ceo' status
        Handler->>Store: "resolveConflict(conflict.id, 'resolved', resolutionText)"
        Handler->>Staff: "sendDirectMessage(threadChatId, 'قرار CEO: ...')"
        Handler-->>Ingress: "Decision: { action: 'reply', replyText: 'تم تنفيذ القرار وإبلاغ الفريق' }"
      end
    end

    Handler->>Store: "listRoster(activeOnly=true) (ceo-command-handler.ts:153)"
    Store-->>Handler: "roster: [{ name: 'أحمد', role: 'Sales Lead', phone: '2010...' }]"

    Handler->>Store: "listFollowUpThreads(10) (ceo-command-handler.ts:158)"
    Store-->>Handler: "activeThreads"

    Handler->>LLM: "generateContent(executiveRouterPrompt) (ceo-command-handler.ts:215)"
    Note over LLM: Evaluates intent against roster & active threads<br/>Resolves 'أحمد' to '2010...'<br/>Formats polite message for employee
    LLM-->>Handler: "JSON: { isExecutiveCommand: true, targetPhone: '2010...', messageToSend: '...', taskSummary: '...' }"

    alt isStatusInquiry = true (CEO asked: "هل رد أحمد؟")
      Handler-->>Ingress: "Decision: { action: 'reply', replyText: statusAnswer }"
      Ingress->>CEO: "Reply with grounded status from follow-up thread"
    else isExecutiveCommand = true
      Handler->>Store: "createPendingCommand(command) (ceo-settings.ts:220)"
      alt Autopilot CEO mode enabled
        Handler->>Staff: "sendDirectMessage(targetChatId, messageToSend, logicalId)"
        Handler->>Store: "startFollowUpThread(targetChatId, employeeName, taskSummary)"
        Handler-->>Ingress: "Decision: { action: 'reply', replyText: 'تم إرسال الرسالة إلى أحمد وبدء المتابعة' }"
      else Approval required
        Handler->>Ingress: "saveExecutiveDraft(command) (executive-drafts.ts:12)"
        Handler->>SSE: "broadcast('new_draft', executiveDraft)"
        Handler-->>Ingress: "Decision: { action: 'reply', replyText: 'تم تجهيز المسودة بانتظار اعتمادك' }"
      end
    end
  end
```

---

## 3. Executive SQLite Tables

| Table Name | Responsibility | Key Columns | Citation |
|---|---|---|---|
| `ceo_executive_settings` | CEO identity, verified phone, auto-send mode | `id, ceo_phone, auto_send_enabled, updated_at` | [`ceo-settings.ts:196`](../../../src/agent/team-coordinator/executive/ceo-settings.ts#L848) |
| `team_roster` | Team directory, roles, phone numbers, aliases | `id, name, role, phone, aliases_json, active` | [`ceo-settings.ts:212`](../../../src/agent/team-coordinator/executive/ceo-settings.ts#L606) |
| `ceo_followup_threads` | Tracked employee delegations & reply state | `id, chat_id, employee_name, task_summary, state, status` | [`ceo-settings.ts:228`](../../../src/agent/team-coordinator/executive/ceo-settings.ts#L869) |
| `team_conflicts` | Escalated inter-team disputes awaiting CEO choice | `id, thread_chat_id, summary, options_json, status` | [`ceo-settings.ts:240`](../../../src/agent/team-coordinator/executive/ceo-settings.ts#L898) |
| `ceo_pending_commands` | Command audit log & drafted executive dispatches | `id, raw_text, parsed_json, status, created_at` | [`ceo-settings.ts:246`](../../../src/agent/team-coordinator/executive/ceo-settings.ts#L860) |
