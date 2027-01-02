import { existsSync } from 'node:fs';
import { resolveDataPath } from '../../domain/data-dir';

/**
 * #247 part 2: the one list of runtime data files. Every store resolves its file through
 * `dataFilePath`, so a backup (#249), a privacy export and `db status` see the whole data directory,
 * and a new store cannot add a file without adding it here (a test scans the sources).
 *
 * The files stay separate for now, as decided for #247: one registry rather than one database.
 */
export interface DataFileSpec {
  /** File name inside the data directory. */
  readonly file: string;
  /** The module that creates the file and owns its schema. */
  readonly owner: string;
  /** What the file holds, in a few words. */
  readonly holds: string;
  /** The name the same data had when its store was built on its own, before #247. */
  readonly legacyName?: string;
}

export const DATA_FILES = {
  main: {
    file: 'fable_whatsapp.db',
    owner: 'src/domain/db.ts (SqliteStore, through MemoryStore), the CRM and the Team Coordinator',
    holds: 'chats, messages, drafts, contact dossiers, the send and inbound ledgers, CRM, broadcasts, memory and Team Coordinator tables',
  },
  executive: {
    file: 'executive-ceo.sqlite',
    owner: 'src/agent/team-coordinator/executive/ceo-settings.ts',
    holds: 'executive assistant settings, team threads and follow-ups, reply routing and mediation decisions',
  },
  teamConsensus: {
    file: 'team-consensus.sqlite',
    owner: 'src/agent/team-coordinator/executive/team-consensus-engine.ts',
    holds: 'team proposals and votes',
  },
  knowledge: {
    file: 'agent-knowledge.sqlite',
    owner: 'src/agent/brand-knowledge.ts',
    holds: 'brand sources and knowledge chunks',
    legacyName: 'brand-knowledge.sqlite',
  },
  actions: {
    file: 'agent-actions.sqlite',
    owner: 'src/agent/tools.ts',
    holds: 'agent workflows and tool runs',
  },
  connectors: {
    file: 'agent-connectors.sqlite',
    owner: 'src/agent/connector-settings.ts',
    holds: 'brand sheet connectors',
  },
  customers: {
    file: 'agent-customer.sqlite',
    owner: 'src/agent/customer-context.ts',
    holds: 'customer facts and cases',
    legacyName: 'agent-customer-context.sqlite',
  },
  followups: {
    file: 'agent-followups.sqlite',
    owner: 'src/agent/follow-ups.ts',
    holds: 'engagement triggers and opt-outs',
  },
  quality: {
    file: 'agent-quality.sqlite',
    owner: 'src/agent/quality-loop.ts',
    holds: 'answer evaluations',
  },
  flywheel: {
    file: 'agent-flywheel.sqlite',
    owner: 'src/flywheel/flywheel-store.ts',
    holds: 'live flywheel judge verdicts, proposals, retrieval observations, and judge runs',
  },
  salesCatalog: {
    file: 'sales-catalog.sqlite',
    owner: 'src/sales/catalog-store.ts',
    holds: 'the product catalog, feed sources, and sync runs',
  },
  salesPipeline: {
    file: 'sales-pipeline.sqlite',
    owner: 'src/sales/pipeline-store.ts',
    holds: 'sales deals, sales settings, store orders, store webhook events, cancellation requests, delivery zones, and commercial proposals',
  },
  promptVersions: {
    file: 'prompt-versions.sqlite',
    owner: 'src/prompts/prompt-versions.ts',
    holds: 'immutable prompt layer versions and the pointer each scope currently resolves to',
  },
  attribution: {
    file: 'attribution.sqlite',
    owner: 'src/attribution/store.ts',
    holds: 'first-touch ad attribution: click ids, campaign fields and later touches',
  },
  taskClaims: {
    file: 'task-claims.sqlite',
    owner: 'src/agent/task-switch-engine.ts',
    holds: 'task claims and dependencies',
  },
  initiatedConversations: {
    file: 'initiated-conversations.sqlite',
    owner: 'src/agent/conversation-initiator.ts',
    holds: 'conversations the agent started',
  },
  inboundPlanner: {
    file: 'inbound-planner.sqlite',
    owner: 'src/agent/inbound-planner.ts',
    holds: 'planned inbound turns',
  },
  contactIdentity: {
    file: 'contact-identity.sqlite',
    owner: 'src/identity/contact-directory.ts',
    holds: 'contacts, their aliases and merges',
  },
  rsiLedger: {
    file: 'rsi-ledger.sqlite',
    owner: 'src/domain/rsi-ledger.ts',
    holds: 'self-improvement transitions and weights',
  },
  proactiveIntelligence: {
    file: 'proactive-intelligence.sqlite',
    owner: 'src/agent/proactive-intelligence-store.ts',
    holds: 'commitments, proactive opportunities, playbook modes, knowledge gaps, and learning stats',
  },
  sallaControl: {
    file: 'salla_control.sqlite',
    owner: 'src/salla/db/repository.ts',
    holds: 'Salla SaaS tenants with their sealed OAuth tokens, and the masked Salla webhook receipt ledger (only when SALLA_ENABLED=1)',
  },
  auditChain: {
    file: 'audit-chain.sqlite',
    owner: 'src/security/audit-chain.ts',
    holds: 'the hash-chained, append-only audit of entity changes and sensitive reads (ids and redacted diffs only)',
  },
} as const satisfies Record<string, DataFileSpec>;

export type DataFileId = keyof typeof DATA_FILES;

/** Directories of state that is not SQLite. */
export const DATA_DIRECTORIES = {
  session: { dir: 'session', holds: 'the WhatsApp session keys (Baileys); whoever has them can use the number' },
  learning: { dir: 'learning', holds: 'the workbook and notebook of learned rules' },
  assistantConfig: { dir: 'assistant-config', holds: 'the assistant persona and policy' },
  // #579: lazily downloaded media bytes, content-hash keyed; descriptors in the main database own their lifecycle.
  mediaCache: { dir: 'media-cache', holds: 'cached WhatsApp media bytes fetched on demand, named by content hash' },
  // #929: the rows a portable restore changed, as they were, so the owner can undo it; erasing a contact clears them.
  restoreSnapshots: { dir: 'restore-snapshots', holds: 'the rows a portable restore changed, as they were, so the restore can be undone' },
} as const;

/**
 * #217: files shared by every account process, kept outside every account's data directory, so a
 * data-directory backup or restore never carries them. Each lives in its own owner-only directory.
 */
export const REGISTRY_FILES = {
  accountRegistry: { file: 'accounts.sqlite', owner: 'src/accounts/account-binding.ts', holds: 'the account registry: account instances, their directories and lifecycle audit' },
} as const;

/** State files that are not SQLite, at the top of the data directory. */
export const STATE_FILES = {
  fablePatchSnapshots: { file: 'fable-patch-snapshots.json', holds: 'saved settings snapshots from Fable patches' },
  // The key that seals saved MCP connector credentials; without it a restore loads them disabled.
  mcpVaultKey: { file: 'mcp-vault.key', holds: 'the key that seals saved MCP connector credentials', private: true },
  // #901: what Embedded Signup connected; the business token in it is sealed with the vault key.
  metaCloudConnection: { file: 'meta-cloud-connection.json', holds: 'the Meta Cloud number Embedded Signup connected, with its sealed business token', private: true },
} as const satisfies Readonly<Record<string, { file: string; holds: string; private?: true }>>;

/** The path of a registered data file inside the data directory; `:memory:` stays in memory. */
export function dataFilePath(id: DataFileId, dataDir?: string): string {
  return resolveDataPath(DATA_FILES[id].file, dataDir);
}

const isDataFileId = (value: string): value is DataFileId => Object.hasOwn(DATA_FILES, value);
const registered: Readonly<Record<DataFileId, DataFileSpec>> = DATA_FILES;

/** Every registered file id, in registry order. */
export const DATA_FILE_IDS: readonly DataFileId[] = Object.keys(DATA_FILES).filter(isDataFileId);

/** A registered file's entry, typed with its optional older name. */
export function dataFileSpec(id: DataFileId): DataFileSpec {
  return registered[id];
}

/**
 * Like `dataFilePath`, but a store that was built on its own before #247 may have written its data
 * under its older name: while only that file exists, it stays in use. With both, neither is chosen
 * silently, the same rule the PostgreSQL importer applies. The check runs when a store opens; two
 * processes starting at the same moment on a data directory with only the older file can still
 * disagree, so a backup or an import checks again.
 */
export function existingDataFilePath(id: DataFileId, dataDir?: string): string {
  const path = dataFilePath(id, dataDir);
  const { file, legacyName } = registered[id];
  if (path === ':memory:' || !legacyName) return path;
  const legacy = resolveDataPath(legacyName, dataDir);
  if (!existsSync(legacy)) return path;
  if (existsSync(path)) {
    throw new Error(`Both ${file} and ${legacyName} exist in the data directory; inspect and consolidate them before starting`);
  }
  return legacy;
}

const BY_NAME = new Map<string, DataFileId>(
  Object.keys(DATA_FILES).filter(isDataFileId).flatMap((id) => {
    const { file, legacyName } = registered[id];
    return (legacyName ? [file, legacyName] : [file]).map((name) => [name, id] as const);
  })
);

/** The registry entry for a file given relative to the data directory, under its name or an older one. */
export function registeredDataFile(relativePath: string): DataFileId | undefined {
  return BY_NAME.get(relativePath);
}
