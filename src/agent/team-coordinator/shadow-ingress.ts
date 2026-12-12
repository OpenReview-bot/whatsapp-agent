import type { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { InboundJobLedger, type InboundJob, type MetaInboundProvenance, type MetaReplyContext } from '../../domain/inbound-job-ledger';
import { sqliteTransaction } from '../../domain/sqlite-values';
import type { ChatMessage } from '../../domain/types';
import type { ContactIdentityDirectory } from '../../identity/contact-directory';
import { TeamPolicyStore, type TeamAuthority } from './policy-store';
import { migrateCoordinatorSchema } from './schema';
import { TeamInboundRouter } from './routing';
import { openDatabase } from '../../persistence/sqlite/datastore';
import { DATA_FILES } from '../../persistence/sqlite/data-files';

export interface ShadowMetaSetup {
  syntheticTestOnly: true;
  // Provider phone-number ID is not the internal coordinator account ID.
  mapping: TeamAuthority & { providerPhoneNumberId: string };
}

export function validateShadowMetaSetup(setup: ShadowMetaSetup, context: {
  mode: string; profile: string; brandId: string | undefined; providerPhoneNumberId: string;
  isolatedDataDir: boolean; transportInjected: boolean; autoConnectOff: boolean;
}): void {
  if (!setup.syntheticTestOnly || process.env.NODE_ENV !== 'test' || context.mode !== 'meta-cloud'
    || context.profile !== 'CORE_MINIMAL' || !context.isolatedDataDir || !context.transportInjected
    || !context.autoConnectOff || setup.mapping.brandId !== context.brandId
    || setup.mapping.providerPhoneNumberId !== context.providerPhoneNumberId) {
    throw new Error('Shadow coordinator ingress is available only with an explicit matching synthetic Meta fixture');
  }
}

/** No effect dispatch or customer processing; the existing inbound ledger is the only work ledger. */
export class ShadowMetaIngress {
  private readonly db: Database;
  private readonly ledger: InboundJobLedger;
  private readonly router: TeamInboundRouter;
  private readonly mapping: ShadowMetaSetup['mapping'];

  constructor(dataDir: string, setup: ShadowMetaSetup, directory: ContactIdentityDirectory) {
    this.mapping = Object.freeze({ ...setup.mapping });
    this.db = openDatabase(join(dataDir, DATA_FILES.main.file), { create: false, foreignKeys: true });
    try {
      this.ledger = new InboundJobLedger(this.db);
      migrateCoordinatorSchema(this.db);
      const store = new TeamPolicyStore(this.db, this.mapping, directory);
      this.router = new TeamInboundRouter(this.db, store, directory);
    } catch (error) { this.db.close(); throw error; }
  }

  accept(message: ChatMessage, provenance: MetaInboundProvenance, replyContext: MetaReplyContext, owner: string, now: number): boolean {
    if (!this.matchesProvider(provenance, message)) return false;
    const id = InboundJobLedger.jobIdFor(message.chatId, message.id);
    const existing = this.ledger.getJob(id);
    if (existing?.provenance?.shadow) return true;
    if (!this.router.knowsParticipant(message.chatId)) return false;
    if (existing) return true;
    const { workspaceId, transportAccountId } = this.mapping;
    const { job, created } = sqliteTransaction(this.db, 'immediate', () => this.ledger.createJobInTransaction(
      { ...message, nativeMessageId: provenance.providerMessageId }, now,
      { ...provenance, shadow: { workspaceId, transportAccountId, replyContext } },
    ));
    if (created) {
      const claim = this.ledger.claim(job.id, owner, now);
      if (claim) this.finishClaim(claim, now);
    }
    return true;
  }

  /** A reserved shadow job is never returned to the legacy customer lane. */
  finishClaim(claim: InboundJob, now: number): void {
    sqliteTransaction(this.db, 'immediate', () => {
      const job = this.ledger.getJob(claim.id);
      const provenance = job?.provenance;
      const shadow = provenance?.shadow;
      const owner = claim.leaseOwner;
      if (!job || !provenance || !shadow || !owner || job.state !== 'claimed' || job.leaseOwner !== owner
        || job.attemptCount !== claim.attemptCount || job.leaseExpiresAt === undefined || job.leaseExpiresAt <= now
        || shadow.workspaceId !== this.mapping.workspaceId || shadow.transportAccountId !== this.mapping.transportAccountId
        || !this.matchesProvider(provenance, job.payload)) return;

      const outcome = this.router.consume({
        jobId: job.id, claimOwner: owner, attempt: job.attemptCount, historical: false,
        providerMessageId: provenance.providerMessageId, transportAccountId: shadow.transportAccountId,
        chatId: job.chatId, participantId: job.payload.sender,
      }, now);
      if (outcome.kind === 'team' || outcome.kind === 'unresolved' || outcome.kind === 'duplicate') {
        this.ledger.complete(job.id, now);
      }
    });
  }

  close(): void { this.db.close(); }

  private matchesProvider(proof: MetaInboundProvenance, message: ChatMessage): boolean {
    return proof.provider === 'meta-cloud' && proof.brandId === this.mapping.brandId
      && proof.transportAccountId === this.mapping.providerPhoneNumberId && proof.providerMessageId === message.id
      && message.chatId === message.sender && !message.isFromMe && message.type === 'text';
  }
}
