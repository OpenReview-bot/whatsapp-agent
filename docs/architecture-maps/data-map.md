# Data Architecture Map: SQLite, Postgres Mirror, Redis & Memory Files

> **File:** `docs/architecture-maps/data-map.md`  
> **Source:** [`src/domain/memory-store.ts`](../../src/domain/memory-store.ts#L18-L420), [`src/domain/send-ledger.ts`](../../src/domain/send-ledger.ts#L380-L760), [`src/domain/inbound-job-ledger.ts`](../../src/domain/inbound-job-ledger.ts#L225-L290), [`src/domain/learning-memory.ts`](../../src/domain/learning-memory.ts#L111-L220), [`src/domain/redis-cache.ts`](../../src/domain/redis-cache.ts#L39-L80), [`supabase/migrations/20261107000001_learning_memory_engine.sql`](../../supabase/migrations/20261107000001_learning_memory_engine.sql)

---

## 1. Storage Tiers & Authority Topology

The system operates across four distinct data storage tiers with explicit authority boundaries ([`docs/persistence-ownership.md`](../../docs/persistence-ownership.md)):

```
[Authoritative Tier: Local Disk]
├── SQLite (data/memory.sqlite)       <- Authoritative for chats, messages, drafts, send/inbound ledgers
└── Markdown (data/learning/*.md)    <- Authoritative for behavioral rules (workbook) & observations (notebook)

[Non-Authoritative Auxiliary Tiers]
├── Postgres (wa_agent.* on Supabase) <- Asynchronous remote backup mirror for learning states (fails open)
└── Redis (wa:mem:*)                  <- Ephemeral L2 read cache with 1800s TTL (fails open to memory)
```

> [!IMPORTANT]
> **Single Source of Truth Invariant (`FL-001`, `FL-070`)**: Runtime transactions (`chats`, `messages`, `drafts`, `send_intents`, `inbound_jobs`) execute strictly against SQLite. Setting `DATASTORE=postgres` throws an explicit startup refusal. Postgres acts solely as a remote mirror for learning markdown snapshots.

---

## 2. SQLite Table Groups (`data/memory.sqlite`)

SQLite schema evolution is strictly versioned via integer migrations in `schema_migrations` ([`src/persistence/sqlite/migrations.ts:41`](../../src/persistence/sqlite/migrations.ts#L41), [`FL-070`](../../failure-lessons/070-unversioned-sqlite-schema-evolution-and-silent-migration-failures.md)).

### 2.1. Core Chat, Messaging & Customer Dossiers
| Table Name | Authoritative? | Key Writers (`path:line`) | Key Readers (`path:line`) | Lifecycle / Retention |
|---|---|---|---|---|
| `chats` | **Yes** | `SqliteStore.saveChat` ([`memory-store.ts:210`](../../src/domain/memory-store.ts#L210)), `updateChatMode` ([`L240`](../../src/domain/memory-store.ts#L240)) | `SqliteStore.getChat` ([`L225`](../../src/domain/memory-store.ts#L225)), `listChats` ([`L230`](../../src/domain/memory-store.ts#L230)) | Permanent until manual delete |
| `messages` | **Yes** | `SqliteStore.saveMessage` ([`L260`](../../src/domain/memory-store.ts#L260)), `updateMessageStatus` ([`L280`](../../src/domain/memory-store.ts#L280)) | `SqliteStore.getMessages` ([`L270`](../../src/domain/memory-store.ts#L270)), `getMessage` ([`L275`](../../src/domain/memory-store.ts#L275)) | Permanent conversation log |
| `drafts` | **Yes** | `SqliteStore.saveDraft` ([`L310`](../../src/domain/memory-store.ts#L310)), `updateDraftStatus` ([`L325`](../../src/domain/memory-store.ts#L325)) | `SqliteStore.getPendingDrafts` ([`L318`](../../src/domain/memory-store.ts#L318)) | Deleted upon reject / send |
| `contact_dossiers` | **Yes** | `SqliteStore.saveContactDossier` ([`L350`](../../src/domain/memory-store.ts#L350)), `updateDossierExtracts` ([`L370`](../../src/domain/memory-store.ts#L370)) | `SqliteStore.getContactDossier` ([`L360`](../../src/domain/memory-store.ts#L360)) | Continuously merged profile |
| `contact_memories` | **Yes** | `SqliteStore.addContactMemory` ([`L400`](../../src/domain/memory-store.ts#L400)) | `SqliteStore.getContactMemories` ([`L410`](../../src/domain/memory-store.ts#L410)) | Append-only contact facts |

### 2.2. Distributed State Machines & Ingestion Ledgers
| Table Name | Authoritative? | Key Writers (`path:line`) | Key Readers (`path:line`) | Lifecycle / Retention |
|---|---|---|---|---|
| `send_intents` | **Yes** | `SendLedger.insertIntent` ([`send-ledger.ts:390`](../../src/domain/send-ledger.ts#L390)), `accepted` ([`L615`](../../src/domain/send-ledger.ts#L615)), `advanceReceipt` ([`L740`](../../src/domain/send-ledger.ts#L740)) | `SendLedger.getIntent` ([`L350`](../../src/domain/send-ledger.ts#L350)), `getBySource` ([`L360`](../../src/domain/send-ledger.ts#L360)) | Retained for audit & deduplication |
| `send_attempts` | **Yes** | `SendLedger.claim` ([`L545`](../../src/domain/send-ledger.ts#L545)), `failAttempt` ([`L600`](../../src/domain/send-ledger.ts#L600)) | `SendLedger.getAttempts` ([`L560`](../../src/domain/send-ledger.ts#L560)) | Historical attempt telemetry |
| `send_intent_events` | **Yes** | `SendLedger.event` ([`L320`](../../src/domain/send-ledger.ts#L320)) | `SendLedger.getEvents` ([`L330`](../../src/domain/send-ledger.ts#L330)) | Append-only transition trail |
| `inbound_jobs` | **Yes** | `InboundJobLedger.tryAdmitJob` ([`inbound-job-ledger.ts:225`](../../src/domain/inbound-job-ledger.ts#L225)), `completeJob` ([`L260`](../../src/domain/inbound-job-ledger.ts#L260)) | `InboundJobLedger.getJob` ([`L240`](../../src/domain/inbound-job-ledger.ts#L240)) | Deduplication window (30 days) |
| `inbound_job_events`| **Yes** | `InboundJobLedger.recordEvent` ([`L275`](../../src/domain/inbound-job-ledger.ts#L275)) | `InboundJobLedger.listEvents` ([`L285`](../../src/domain/inbound-job-ledger.ts#L285)) | Append-only turn audit trail |

### 2.3. Knowledge Graph, Identity & Compression Folds
| Table Name | Authoritative? | Key Writers (`path:line`) | Key Readers (`path:line`) | Lifecycle / Retention |
|---|---|---|---|---|
| `kg_entities` | **Yes** | `EntityGraphStore.upsertEntity` ([`entity-graph.ts:140`](../../src/domain/entity-graph.ts#L140)) | `EntityGraphStore.getEntity` ([`L150`](../../src/domain/entity-graph.ts#L150)) | Named entity catalogue |
| `kg_edges` | **Yes** | `EntityGraphStore.insertEdge` ([`L160`](../../src/domain/entity-graph.ts#L160)) | `EntityGraphStore.getEdges` ([`L170`](../../src/domain/entity-graph.ts#L170)) | Relationship graph |
| `conversation_folds`| **Yes** | `FoldRepository.createFold` ([`fold-repository.ts:84`](../../src/domain/fold-repository.ts#L84)) | `FoldRepository.getFoldsForChat` ([`L100`](../../src/domain/fold-repository.ts#L100))| Summarized historical turns |
| `identity_contacts` | **Yes** | `ContactIdentityDirectory.bindRecipient` ([`contact-directory.ts:189`](../../src/identity/contact-directory.ts#L189)) | `ContactIdentityDirectory.revalidateRecipient` ([`L210`](../../src/identity/contact-directory.ts#L210))| Brand-bound recipient identity |
| `brand_sources` | **Yes** | `BrandKnowledgeStore.ingestSource` ([`brand-knowledge.ts:93`](../../src/agent/brand-knowledge.ts#L93)) | `BrandKnowledgeStore.searchChunks` ([`L145`](../../src/agent/brand-knowledge.ts#L145)) | Versioned knowledge base chunks |

### 2.4. Executive Roster, Sales & Marketing
| Table Name | Authoritative? | Key Writers (`path:line`) | Key Readers (`path:line`) | Lifecycle / Retention |
|---|---|---|---|---|
| `ceo_executive_settings` | **Yes** | `CeoExecutiveSettingsStore.updateSettings` ([`ceo-settings.ts:200`](../../src/agent/team-coordinator/executive/ceo-settings.ts#L200)) | `CeoExecutiveSettingsStore.isVerifiedCeoSender` ([`L210`](../../src/agent/team-coordinator/executive/ceo-settings.ts#L210)) | Single-row CEO config |
| `team_roster` | **Yes** | `CeoExecutiveSettingsStore.upsertMember` ([`ceo-settings.ts:215`](../../src/agent/team-coordinator/executive/ceo-settings.ts#L215)) | `CeoExecutiveSettingsStore.listRoster` ([`L220`](../../src/agent/team-coordinator/executive/ceo-settings.ts#L220)) | Staff member whitelist (`FL-066`) |
| `ceo_followup_threads` | **Yes** | `CeoExecutiveSettingsStore.startFollowUpThread` ([`ceo-settings.ts:230`](../../src/agent/team-coordinator/executive/ceo-settings.ts#L230)) | `CeoExecutiveSettingsStore.listFollowUpThreads` ([`L235`](../../src/agent/team-coordinator/executive/ceo-settings.ts#L235)) | Open delegation threads |
| `sales_catalog` | **Yes** | `CatalogStore.upsertProduct` ([`catalog-store.ts:76`](../../src/sales/catalog-store.ts#L76)) | `CatalogStore.verifyCommercialClaims` ([`L112`](../../src/sales/catalog-store.ts#L112)) | Grounded commercial offer catalog |
| `broadcast_campaigns` | **Yes** | `BroadcastStore.insertCampaign` ([`broadcast-store.ts:65`](../../src/domain/broadcast-store.ts#L65)) | `BroadcastStore.getCampaign` ([`L110`](../../src/domain/broadcast-store.ts#L110)) | Marketing campaign definitions |
| `broadcast_recipients` | **Yes** | `BroadcastStore.updateRecipientStatus` ([`broadcast-store.ts:195`](../../src/domain/broadcast-store.ts#L195)) | `BroadcastStore.listRecipients` ([`L120`](../../src/domain/broadcast-store.ts#L120)) | Per-recipient broadcast delivery state |
| `broadcast_opt_outs` | **Yes** | `BroadcastStore.addOptOut` ([`broadcast-store.ts:185`](../../src/domain/broadcast-store.ts#L185)) | `BroadcastStore.isOptedOut` ([`L180`](../../src/domain/broadcast-store.ts#L180)) | Global unsubscribe suppression list |

---

## 3. Postgres Supabase Mirror (`wa_agent.*`)

Mirrored asynchronously when `DATABASE_URL` is set and `LEARNING_REMOTE_MIRROR != '0'` ([`src/domain/learning-memory.ts:210`](../../src/domain/learning-memory.ts#L210)).

| Postgres Table | Authority | Writers (`path:line`) | Readers (`path:line`) | Description |
|---|---|---|---|---|
| `wa_agent.learning_states` | **Mirror Only** | `PostgresLearningStore.saveLearningState` ([`learning-store.ts:58`](../../src/persistence/postgres/learning-store.ts#L58)) | `PostgresLearningStore.getLearningState` ([`L76`](../../src/persistence/postgres/learning-store.ts#L76)) | Remote backup of `workbook.md` & `notebook.md` with sha256 |
| `wa_agent.learning_reflections` | **Mirror Only** | `PostgresLearningStore.saveReflectionRun` ([`learning-store.ts:99`](../../src/persistence/postgres/learning-store.ts#L99)) | Dashboard learning telemetry query | Offline background reflection history |
| `wa_agent.learning_feedback_events`| **Mirror Only** | `api.ts` `POST /api/learning/feedback` ([`api.ts:890`](../../src/server/api.ts#L890)) | Learning distillation analytics | Human feedback votes on agent responses |
| `wa_agent.thread_learning_status` | **Mirror Only** | `PostgresLearningStore.markThreadReflected` ([`learning-store.ts:266`](../../src/persistence/postgres/learning-store.ts#L266)) | Reflection scheduling queries | Tracks threads processed by reflection worker |

---

## 4. Redis L2 Cache Keys

Managed by `RedisMemoryCache` ([`src/domain/redis-cache.ts:39`](../../src/domain/redis-cache.ts#L39)). Fails open to in-memory/SQLite if unavailable.

| Key Pattern | TTL | Writers (`path:line`) | Readers (`path:line`) | Purpose |
|---|---|---|---|---|
| `wa:mem:<sha256(key)[0:32]>` | 1800s (30m) | `EnterpriseMemoryStore.set` ([`redis-cache.ts:65`](../../src/domain/redis-cache.ts#L65)) | `EnterpriseMemoryStore.get` ([`redis-cache.ts:55`](../../src/domain/redis-cache.ts#L55)) | Fast L2 cached reads for contact dossiers & chat metadata |

---

## 5. Local Markdown Memory Files (`data/learning/`)

Managed by `DualMemoryManager` ([`src/domain/learning-memory.ts:111`](../../src/domain/learning-memory.ts#L111)).

| File Path | Authority | Writers (`path:line`) | Readers (`path:line`) | Compaction Policy |
|---|---|---|---|---|
| `data/learning/workbook.md` | **Authoritative** | `DualMemoryManager.commitCompactedRules` ([`learning-memory.ts:195`](../../src/domain/learning-memory.ts#L195)) | `ModeratorAgent.buildSystemPrompt` ([`moderator-agent.ts:150`](../../src/ai/moderator-agent.ts#L150)) | Gated by human approval; capped at 15 rules / 2500 tokens (`FL-004`, `FL-065`) |
| `data/learning/notebook.md` | **Authoritative** | `DualMemoryManager.appendObservation` ([`learning-memory.ts:149`](../../src/domain/learning-memory.ts#L149)) | `DualMemoryManager.distillRules` ([`learning-memory.ts:175`](../../src/domain/learning-memory.ts#L175)) | Append-only raw observations; cleaned during workbook distillation |
