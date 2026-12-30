# ADR-0002: Many WhatsApp numbers per business

- Status: Accepted (Decisions 1A and 2A recorded on #505, 2026-12-22)
- Issue: #505
- Evidence baseline: `main` after #893 (2026-12-24)

**Decision:** one process per WhatsApp number, each number serving one brand; the customer is one
identity per brand, while conversation state stays with the number.

## Context

A business that runs several WhatsApp numbers (a sales line and a support line, or one number per
branch) had to run separate deployments with no shared customer state. The original design
questions on #505 were: session ownership per number, per-number persona and routing, contact
identity across numbers, broadcast scoping, and failure isolation.

What the code enforces today:

- **One session per process.** `src/transport/session-ownership.ts` takes exclusive single-host
  ownership of one session directory and fails closed on a network filesystem. Baileys runs one
  socket, and the Meta Cloud client (`src/transport/meta-cloud-api.ts`) serves one
  `phoneNumberId` and rejects webhooks for any other with `identity_mismatch`.
- **One registered account per process.** Since #217 to #220, `src/accounts/account-binding.ts`
  binds a process to exactly one active account from the registry
  (`src/accounts/account-registry.ts`). Each account record carries its own `brandId`, transport,
  number attribute, data directory and session directory, and a process can never open another
  account's files. The runtime still reads its `brandId` from an option or
  `AGENT_AUTOPILOT_BRAND_ID` (`src/index.ts`), and binding does not compare it with the account's
  `brandId` (`src/accounts/account-binding.ts`). Requests carry a typed account scope (#219), and pairing uses per-account
  leases and owner-approved grants (#218, #220).
- **The customer's chat id is usually the customer's phone JID, but not always.** Meta intake
  builds the chat id from the sender's number (`src/transport/meta-cloud-webhook.ts`). On Baileys,
  `canonicalizeJid` keeps an `@lid` JID unchanged when no phone mapping resolves
  (`src/transport/whatsapp-socket-core.ts`), so one customer can hold a `@lid` chat and a phone
  chat. Their chat rows join only when `mergeChat` runs, which happens when the incoming message
  carries a known LID mapping and the LID chat exists (`src/agent/inbound-message-handler.ts`,
  `src/domain/chat-merge-store.ts`). The identity directory can also link the two through provider
  evidence or owner review (`src/identity/contact-directory.ts`), but that link is a reversible
  identity record and moves no chat rows by itself.
- **Transport health is per process.** The mute watchdog and the transport-health rows have no
  notion of a second number.

## Decision

1. **One number serves one brand (1A).** The registered account is the number scope: `numberId`
   is the account id, and its `brandId` names the business it serves. Persona, routing and reply
   policy resolve in this order: number override, then brand default, then platform default.
2. **One customer is one identity, scoped to the brand (2A).** Dossiers, CRM and sales history
   stay keyed by the customer JID and are shared by every number of the same brand. Conversation
   state (the 24-hour service window, unread counts, assignment, lifecycle status and delivery
   receipts) belongs to one number: `(numberId, chatId)`.
3. **One process per number, under a supervisor.** Many sockets in one process would share an
   event loop and a watchdog with no isolation and buy nothing a supervisor does not. This also
   matches how the product is sold: a managed setup run per customer.

Non-goals: merging one customer's conversations on two numbers into one thread, sharing a 24-hour
window across numbers, one number fronting several brands, and any change to how the moderator
evaluates policy.

## Consequences for the code

- Process-per-account already gives each number its own conversation state, because each account
  has its own data directory. Decision 2 therefore needs the brand-scoped stores to move out of the
  account directory, and nothing needs a `number_id` column while numbers never share a store.
- A shared brand store is the one place two processes write the same SQLite files. It must stay
  on one host and run in WAL mode. The session guard checks only the session directory
  (`src/transport/session-ownership.ts`), so Phase 1 must check that the brand directory is on a
  local filesystem before any process opens it. It is the only directory a process may open
  outside its own account directory. Its path is recorded in
  the registry, so the isolation rule becomes "own account directory plus own brand directory".
- A broadcast or template send names its sending account. Template approval, messaging limits
  and quality rating belong to the number, so preflight refuses a template the sending number has
  not had approved.

## Phased plan

Each phase ships on its own, and a single-number install sees no change in any of them.

- **Phase 0, the number scope (done).** The account registry, per-account directories, typed
  request scope and pairing grants landed in #217 to #220 (#772 to #778). The account id is the
  number scope.
- **Phase 1, brand-shared customer stores.** Add a brand directory to the registry, move the
  brand-scoped stores (dossiers, CRM, sales, learning memory) into it with a journaled migration,
  and keep conversation state in the account directory. Three rules come with it:
  - Startup refuses a runtime `brandId` that differs from the bound account's, and the migration
    rewrites existing rows from the runtime value to the registry value so no record is orphaned.
  - Brand-shared rows key on the phone JID once a `@lid` chat is linked; until then they stay under
    the `@lid` key. `mergeChat` moves them when it runs, and Phase 1 adds the step that moves them
    when the identity directory records a link.
  - The brand directory must pass the same local-filesystem check as the session directory.

  A registry with one account per brand behaves exactly as today.
- **Phase 1b, Meta webhook routing.** One Meta webhook can carry changes for several phone
  numbers (`src/transport/meta-cloud-api.ts`), and each number-bound parser rejects the whole
  payload when it meets another number's change (`src/transport/meta-cloud-webhook.ts`). Before a
  second Meta number goes live, an authenticated router verifies the signature once, splits the
  payload by `phone_number_id`, hands each part to its account's process, and acknowledges Meta
  only after every part is accepted or durably queued.
- **Phase 2, per-number persona and policy.** Resolve persona, routing, working hours and reply
  policy as number override, then brand default, then platform default.
- **Phase 3, number-scoped sends.** Broadcasts and template sends name their account; preflight
  checks template approval and limits for that number.
- **Phase 4, supervision.** A supervisor runs one process per active account, restarts it on
  failure, and reports per-number health and alerts in the owner dashboard.

Phases 2 to 4 depend on Phase 1 only where they read brand-scoped data. Implementation slices are
filed from this plan when Phase 1 is scheduled.
