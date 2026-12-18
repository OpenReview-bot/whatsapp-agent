# FL-066: Cross-Domain Pipeline Contamination Between Staff and Customer Lanes

## Context
Executive autopilot delegation, internal team roster coordination, and multi-lane message routing (`src/agent/executive-autopilot.ts`, `src/agent/conversation-coordinator.ts`, `src/agent/conflict-mediator.ts`, `src/domain/roster.ts`). Tracked in PR #360, #362, #364 and Issues #301, #288, #287.

Additional evidence: #360 `a2fd18e7` kept employee replies to executive follow-ups out of the customer pipeline, #364 `d1889060` detected employees waiting on each other through the roster after a roster member id (`member_<digits>`) was stored where a task key was expected, #378 `9515855f` triaged employee replies before they reached the CEO instead of forwarding them word for word, and #540 `702c766e` kept mediation briefs advisory and private.

## What happened
1. **Customer Funnel Contamination (Issue #301)**: When the CEO used WhatsApp to delegate a task to an employee, the employee's reply was forwarded to the CEO, but **simultaneously entered the public customer sales and moderation pipeline**! The customer-facing persona replied to the colleague with *"Thanks for contacting us! How can I help you today?"*, and the CRM engine automatically generated a new `lead` CRM dossier for the employee with a `[CEO Follow-up Task]` note.
2. **Breach of Staff Chat Confidentiality (Issue #288)**: In peer conflict mediation, when an employee reported waiting on a teammate, `ConflictMediator` inspected the teammate's private 1-on-1 messages with the bot and, upon resolving, automatically quoted the teammate's private chat text into the other employee's chat without owner approval.
3. **Deadlock Detection Key Inversion (Issue #287)**: `detectDeadlocks` failed to detect circular dependencies between employees because it checked internal roster IDs (`member_<digits>`) against chat JIDs. The unit test only passed because it manually seeded JIDs into the roster field.

## Observable symptom
- Internal company staff received automated sales pitches and customer support greetings from their own company's WhatsApp number.
- Employees appeared in the CRM dashboard as customer sales leads.
- Private 1-on-1 communications between employees and the executive assistant leaked across employee chats.

## Impact
- High embarrassment, internal organizational confusion, and severe privacy violations from leaking confidential staff communications.
- CRM pipeline pollution with internal employee profiles.

## Incorrect assumption
1. Assuming all inbound WhatsApp messages originate from external customers unless proven otherwise.
2. Assuming internal operational coordination tools can safely share the same turn lifecycle and CRM persistence as external lead funnels.

## Root cause
- **Confirmed**: Failure to enforce domain boundaries at message ingress. Inbound messages from recognized roster staff were not isolated from the customer turn coordinator and CRM dossier extractors.

## Why the architecture allowed it
The messaging pipeline treated WhatsApp JIDs as homogeneous identities. Inbound webhooks were dispatched into a single shared processing stream where CRM extraction and sales moderation were unconditionally active.

## Fix
1. **Ingress Domain Boundary Isolation (`src/agent/conversation-coordinator.ts`)**: Messages originating from recognized team roster members or tied to an active executive follow-up thread are strictly claimed by the executive assistant module. They are completely isolated from customer pipelines, sales agents, and moderator agents.
2. **CRM Lead Creation Suppression**: Executive delegation turns and staff conversations are explicitly barred from creating CRM dossiers or lead records.
3. **Confidentiality & Draft Mediation (`src/agent/conflict-mediator.ts`)**: Teammate 1-on-1 chat text is treated as strictly confidential. In approval mode, mediation messages become dashboard drafts for owner review (`new_draft` SSE) rather than sending cross-chat quotes automatically.
4. **Normalized Deadlock Detection (`src/domain/roster.ts`)**: Mapped roster IDs to chat JIDs accurately, enabling `detectDeadlocks` to detect genuine circular dependencies.

## Verification
Verified with automated test suites:
- `tests/executive-customer-isolation.test.ts`: confirms staff replies never invoke sales/moderator agents or create CRM records.
- `tests/conflict-mediator.test.ts`: verifies teammate messages remain private and approval mode creates drafts.
- `tests/roster-deadlock.test.ts`: proves circular waits between real roster members are accurately identified.
- Clean execution: `bun test tests/executive-customer-isolation.test.ts`.

## Prevention rule
In multi-tenant or multi-role agent systems, internal staff conversations and external customer funnels MUST be physically segregated at message ingress. Messages from verified internal team members must never execute customer-facing personas, sales funnels, or public CRM extractors. Private peer communications must never be quoted across users without human approval.

## Reusable lesson
When adding internal team collaboration capabilities to a customer-facing bot, never route internal and external traffic through the same conversational pipeline. Enforce domain classification at the boundary before activating CRM, sales, or public support workflows.

## Related code
- `src/agent/conversation-coordinator.ts`
- `src/agent/executive-autopilot.ts`
- `src/agent/conflict-mediator.ts`
- `src/domain/roster.ts`

## Related tests
- `tests/executive-customer-isolation.test.ts`
- `tests/conflict-mediator.test.ts`
- `tests/roster-deadlock.test.ts`

## Status
Resolved
