import { randomUUID } from 'node:crypto';
import type { TtsProvider } from '../ai/providers/speech';
import type { LinkPreviewOutcome } from './link-preview';
import { isPacing, type BroadcastStore } from '../domain/broadcast-store';
import { scrubCredentials } from '../domain/learning-memory';
import type {
  BroadcastApprovalMode,
  BroadcastAudienceFilter,
  BroadcastCampaign,
  BroadcastCampaignSummary,
  BroadcastFollowUpConfig,
  BroadcastPacingConfig,
  BroadcastRecipient,
  BroadcastRichContent,
  BroadcastTransport,
  EligibleContact,
} from '../domain/broadcast-types';
import type { MemoryStore } from '../domain/memory-store';
import {
  describeMetaTemplate,
  syncMetaTemplateLifecycle,
  templateSendBlockReason,
  type MetaTemplateRecord,
  type MetaTemplateStore,
  type MetaTemplateSummary,
} from '../domain/meta-template-lifecycle';
import {
  isTemplateVariableValuesByChatId,
  resolveTemplateBodyParameters,
  resolveTemplateButtonParameter,
  resolveTemplateHeaderParameter,
  validateTemplateVariableCount,
  validateTemplateVariableValues,
} from '../domain/template-variables';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import {
  checkOutboundUrl,
  checkOutboundUrlDeliverable,
  guardedFetch,
  readBodyCapped,
  type DnsLookup,
} from '../security/ssrf-guard';
import { MetaCloudNotSentError, MetaCloudTransportError, type MetaCloudApi, type MetaCloudTemplateComponent } from '../transport/meta-cloud-api';
import { metaRetryDecision } from '../transport/meta-error';
import type { WhatsAppSocketClient } from '../transport/whatsapp-socket';
import { commercialClaimGate } from '../domain/commercial-claims';
import { BAILEYS_ACCOUNT_KEY, type OutboundGate } from '../domain/outbound-budget';
import type { VerificationDecision, WhatsAppVerificationService } from '../domain/whatsapp-verification';import type { BroadcastComposer } from './broadcast-composer';

const OPT_OUT_PATTERN = /\b(stop|unsubscribe|opt[\s-]?out)\b|(?:إلغاء\s*الاشتراك|توقف|لا\s*ترسل|ما\s*ترسلش|وقف\s*الرسايل|مش\s*مهتم|مش\s*عايز\s*رسايل)/i;
const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_MEDIA_FETCH_BYTES = 16 * 1024 * 1024;

export interface CreateBroadcastInput {
  name: string;
  goal: string;
  transport?: BroadcastTransport;
  approvalMode?: BroadcastApprovalMode;
  audiencePrompt?: string;
  audienceFilter?: BroadcastAudienceFilter;
  richContent: BroadcastRichContent;
  /** Explicit Meta template variable values per recipient chat, merged over richContent.templateVariableValues. */
  templateVariableValuesByChatId?: Record<string, Record<string, string>>;
  followUp?: Partial<BroadcastFollowUpConfig>;
  pacing?: Partial<BroadcastPacingConfig>;
  createdBy?: 'owner' | 'agent';
  permissionConfirmed?: boolean;
  signal?: AbortSignal;
}

export interface BroadcastOrchestratorDeps {
  store: BroadcastStore;
  memoryStore: Pick<MemoryStore, 'addMessage'>;
  composer: BroadcastComposer;
  whatsappClient?: Pick<WhatsAppSocketClient, 'sendMessage' | 'sendRichMedia' | 'sendVoiceNote' | 'getState'>;
  metaClient?: Pick<MetaCloudApi, 'sendText' | 'sendRichMedia' | 'sendTemplate' | 'listTemplates'>;
  templateStore?: MetaTemplateStore;
  voiceSynthesizer?: Pick<TtsProvider, 'synthesizeVoice' | 'available' | 'unavailableReason'>;
  voiceName?: (chatId: string) => Parameters<TtsProvider['synthesizeVoice']>[1];
  defaultTransport?: 'baileys' | 'meta-cloud';
  /** #493: onWhatsApp verification preflight/recheck; absent keeps dispatch unchanged. */
  verification?: WhatsAppVerificationService;
  publish?: (event: 'broadcast_updated' | 'broadcast_recipient_updated', data: unknown) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** #503: link-preview resolution for Meta broadcast text (Baileys broadcasts resolve in the socket). */
  resolveLinkPreview?: (text: string) => Promise<LinkPreviewOutcome>;
  /** #257: account-level outbound budget gate for Baileys campaigns; absent keeps dispatch unchanged. */
  outboundGate?: OutboundGate;  /** SSRF guard seams for broadcast media URLs (tests); production uses pinned DNS-validated fetch. */
  mediaFetchImpl?: typeof fetch;
  mediaLookupImpl?: DnsLookup;
  mediaAllowPrivate?: boolean;
}

/** #493: the operator-facing skip reason for a proven not-on-WhatsApp verdict. */
function notOnWhatsAppError(decision: VerificationDecision): string {
  const verifiedAt = decision.checkedAt !== undefined
    ? ` (verified ${new Date(decision.checkedAt).toISOString()})`
    : '';
  return `Not on WhatsApp: this number is not registered on WhatsApp${verifiedAt}. Recheck from verification settings if the number registers.`;
}

function isWithinQuietHours(pacing: BroadcastPacingConfig, now: number): boolean {
  if (!pacing.quietHours) return false;
  const { from, to, timeZone } = pacing.quietHours;
  try {
    const hourStr = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone }).format(new Date(now));
    const hour = Number(hourStr) % 24;
    if (from === to) return false;
    if (from < to) return hour >= from && hour < to;
    return hour >= from || hour < to;
  } catch {
    return true;
  }
}

export class BroadcastOrchestrator {
  private readonly activeDispatches = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: BroadcastOrchestratorDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async previewAudience(filter: BroadcastAudienceFilter = {}, audiencePrompt?: string): Promise<{
    resolvedFilter: BroadcastAudienceFilter;
    contacts: EligibleContact[];
    excludedNoInbound: number;
  }> {
    const parsedPrompt = audiencePrompt?.trim()
      ? await this.deps.composer.parseAudiencePrompt(audiencePrompt)
      : {};
    const resolvedFilter: BroadcastAudienceFilter = {
      ...parsedPrompt,
      ...filter,
      excludeOptedOut: true,
    };
    const contacts = this.deps.store.findEligibleAudience(resolvedFilter, this.now());
    return { resolvedFilter, contacts, excludedNoInbound: this.deps.store.countNoInbound() };
  }

  /**
   * #417 slice 2: syncs the local template lifecycle from Meta. Pages are
   * collected first and persisted in one transaction, so a failed page
   * leaves local state untouched; hitting the page cap is a partial sync
   * (no missing-template marking) rather than a failure.
   */
  async syncMetaTemplates(options: { pageSize?: number; maxPages?: number } = {}): Promise<{
    synced: number; complete: boolean; pages: number;
  }> {
    const meta = this.deps.metaClient;
    if (!meta) throw new Error('Meta Cloud API transport is not available for template sync');
    const templateStore = this.deps.templateStore;
    if (!templateStore) throw new Error('Meta template store is not available');
    return syncMetaTemplateLifecycle((page) => meta.listTemplates(page), templateStore, this.now, options);
  }

  /** Synced templates with their sendability, for API/MCP/doctor surfaces. */
  listMetaTemplates(): {
    templates: MetaTemplateSummary[];
    sync: ReturnType<MetaTemplateStore['getSyncState']> | null;
  } {
    const templateStore = this.deps.templateStore;
    if (!templateStore) return { templates: [], sync: null };
    const sync = templateStore.getSyncState();
    const now = this.now();
    return {
      templates: templateStore.listTemplates().map((record) => describeMetaTemplate(record, sync, now)),
      sync: sync ?? null,
    };
  }

  private syncedTemplate(richContent: BroadcastRichContent): MetaTemplateRecord | undefined {
    if (!this.deps.templateStore || !richContent.templateName) return undefined;
    return this.deps.templateStore.getTemplate(richContent.templateName, richContent.templateLanguage || 'en_US');
  }

  /** Why this campaign's template may not dispatch now, or null when it may. */
  private templateBlockReason(richContent: BroadcastRichContent): string | null {
    if (!this.deps.templateStore || !richContent.templateName) return null;
    return templateSendBlockReason(
      this.syncedTemplate(richContent), this.deps.templateStore.getSyncState(), richContent.templateName
    );
  }

  private campaignUsesMeta(input: CreateBroadcastInput): boolean {
    const transport = input.transport ?? 'auto';
    if (transport === 'meta-cloud') return true;
    if (transport === 'baileys') return false;
    try {
      return this.resolveTransport('auto') === 'meta-cloud';
    } catch {
      return false;
    }
  }

  /**
   * Campaign-level template preflight: everything provable before any
   * recipient work — lifecycle gate, variable count against the campaign
   * body and the synced body, header media/text-variable and button
   * parameter requirements from the synced template, and typo'd values.
   */
  private preflightTemplateCampaign(input: CreateBroadcastInput): void {
    const richContent = input.richContent;
    validateTemplateVariableCount(richContent.templateBody, richContent.templateVariables);
    validateTemplateVariableValues({
      bindings: richContent.templateVariables,
      headerVariable: richContent.templateHeaderVariable,
      buttonValues: richContent.templateButtons?.map((button) => button.urlOrPayload),
      values: richContent.templateVariableValues,
    });
    if (input.templateVariableValuesByChatId && isTemplateVariableValuesByChatId(input.templateVariableValuesByChatId)) {
      for (const values of Object.values(input.templateVariableValuesByChatId)) {
        validateTemplateVariableValues({
          bindings: richContent.templateVariables,
          headerVariable: richContent.templateHeaderVariable,
          buttonValues: richContent.templateButtons?.map((button) => button.urlOrPayload),
          values,
        });
      }
    }
    if (!richContent.templateName || !this.campaignUsesMeta(input)) return;
    const blockReason = this.templateBlockReason(richContent);
    if (blockReason) throw new Error(blockReason);
    const synced = this.syncedTemplate(richContent);
    if (!synced) return;
    if (richContent.templateVariables !== undefined) {
      if (synced.bodyText && synced.bodyText !== richContent.templateBody) {
        validateTemplateVariableCount(synced.bodyText, richContent.templateVariables);
      }
    } else if ((synced.bodyVariableCount ?? 0) > 1) {
      // A legacy single-parameter send cannot satisfy a multi-variable body;
      // the synced body proves it before any recipient is created.
      throw new Error(`Meta template "${synced.name}" requires ${synced.bodyVariableCount} body variables; configure templateVariables to bind them`);
    }
    const headerFormat = synced.headerFormat;
    if (headerFormat === 'IMAGE' || headerFormat === 'VIDEO' || headerFormat === 'DOCUMENT') {
      const required = headerFormat.toLowerCase();
      if (richContent.templateHeaderMediaType && richContent.templateHeaderMediaType !== required) {
        throw new Error(`Meta template "${synced.name}" header requires ${required} media but the campaign provides ${richContent.templateHeaderMediaType}`);
      }
      if (!richContent.templateHeaderMediaUrl?.trim()) {
        throw new Error(`Meta template "${synced.name}" header requires a ${required} media URL (templateHeaderMediaUrl)`);
      }
    }
    if (headerFormat === 'TEXT' && (synced.headerVariableCount ?? 0) > 0 && !richContent.templateHeaderVariable) {
      throw new Error(`Meta template "${synced.name}" header requires a {{1}} variable; set templateHeaderVariable`);
    }
    if (richContent.templateHeaderVariable && !(headerFormat === 'TEXT' && (synced.headerVariableCount ?? 0) > 0)) {
      throw new Error(`Meta template "${synced.name}" header has no text variable, but templateHeaderVariable is set`);
    }
    synced.buttons?.forEach((button, index) => {
      if (!button.urlHasVariable) return;
      const campaignButton = richContent.templateButtons?.[index];
      if (!campaignButton || campaignButton.type !== 'url' || !campaignButton.urlOrPayload?.trim()) {
        throw new Error(`Meta template "${synced.name}" button ${index + 1} requires a URL parameter (templateButtons[${index}].urlOrPayload)`);
      }
    });
  }

  async createCampaign(input: CreateBroadcastInput): Promise<{
    campaign: BroadcastCampaignSummary;
    recipients: BroadcastRecipient[];
  }> {
    if (input.signal?.aborted) throw new Error("Generation cancelled");
    // #417: a binding/body count mismatch, a non-sendable synced template, or
    // an unbound header/button variable dooms every recipient, so fail the
    // campaign here instead of failing each recipient at dispatch.
    this.preflightTemplateCampaign(input);
    if (input.templateVariableValuesByChatId !== undefined && !isTemplateVariableValuesByChatId(input.templateVariableValuesByChatId)) {
      throw new Error('Invalid template variable values');
    }
    const { resolvedFilter, contacts } = await this.previewAudience(input.audienceFilter, input.audiencePrompt);
    if (!contacts.length || (input.richContent.compositionMode && input.audienceFilter?.chatIds && new Set(input.audienceFilter.chatIds).size !== contacts.length)) throw new Error('No eligible audience or selection changed');
    if (input.richContent.compositionMode && (input.approvalMode === 'autonomous' || !input.permissionConfirmed || !input.audienceFilter?.chatIds?.length)) throw new Error('Explicit permission, selection and review required');
    if (input.richContent.compositionMode && (input.transport === 'meta-cloud' || (input.transport !== 'baileys' && this.deps.defaultTransport === 'meta-cloud'))) throw new Error('Studio requires verified Meta template consent integration before enabling Meta transport');
    if (input.richContent.compositionMode && input.richContent.kind === 'template') throw new Error('Studio does not support unverified templates');
    if (input.richContent.compositionMode && input.followUp?.enabled) throw new Error('Studio follow-ups require a new reviewed campaign');
    this.assertMediaUrlLiteral(input.richContent.mediaUrl);
    this.assertMediaUrlLiteral(input.richContent.templateHeaderMediaUrl);
    const approvalMode: BroadcastApprovalMode = input.approvalMode ?? 'preview_approve';
    const transport: BroadcastTransport = input.transport ?? 'auto';
    const followUp: BroadcastFollowUpConfig = {
      enabled: input.followUp?.enabled ?? false,
      delayMinutes: Math.max(1, input.followUp?.delayMinutes ?? 120),
      maxFollowUps: Math.min(3, Math.max(1, input.followUp?.maxFollowUps ?? 1)),
      triggerOn: input.followUp?.triggerOn ?? 'read_no_reply',
      messagePrompt: input.followUp?.messagePrompt?.trim() || 'Send a brief, helpful follow-up checking if they had any questions.',
    };
    const minDelayMs = Math.max(0, input.pacing?.minDelayMs ?? 2500);
    const maxDelayMs = Math.max(minDelayMs, input.pacing?.maxDelayMs ?? 6500);
    const pacing: BroadcastPacingConfig = {
      minDelayMs,
      maxDelayMs,
      ...(input.pacing?.maxWindowMinutes !== undefined ? {maxWindowMinutes: input.pacing.maxWindowMinutes} : {}),
      ...(input.pacing?.quietHours ? { quietHours: input.pacing.quietHours } : {}),
    };

    if (!isPacing(pacing)) throw new Error('Invalid pacing configuration');
    if (pacing.quietHours && !new Intl.DateTimeFormat('en',{timeZone:pacing.quietHours.timeZone}).resolvedOptions().timeZone) throw new Error('Invalid time zone');
    const brandContext = input.richContent.brief?.useBrandKnowledge ? await this.deps.composer.getBrandContext(input.goal) : [];
    const initialRecipientStatus = approvalMode === 'autonomous' ? 'approved' : 'draft';
    // #493: registration preflight before any personalization spend. A
    // proven not-on-WhatsApp contact becomes a skipped recipient with the
    // reason surfaced; unknown verdicts proceed (fail-safe). Meta-bound
    // campaigns skip this entirely — the Cloud API validates server-side.
    const verificationDecisions = this.deps.verification && !this.campaignUsesMeta(input)
      ? await this.deps.verification.verifyMany(contacts.map((contact) => contact.chatId), { source: 'onwhatsapp' })
      : undefined;
    const composedRecipients: Array<{
      chatId: string;
      contactName: string;
      phoneNumber?: string;
      personalizedText: string;
      richContent: BroadcastRichContent;
      status: 'draft' | 'approved' | 'skipped';
      error?: string;
    }> = [];

    for (const contact of contacts) {
      if (input.signal?.aborted) throw new Error("Generation cancelled");
      const verdict = verificationDecisions?.get(contact.chatId);
      if (verdict?.status === 'not_on_whatsapp') {
        composedRecipients.push({
          chatId: contact.chatId,
          contactName: contact.name,
          phoneNumber: contact.phoneNumber,
          personalizedText: input.richContent.messageGoal,
          richContent: input.richContent,
          status: 'skipped',
          error: notOnWhatsAppError(verdict),
        });
        continue;
      }
      const history = this.deps.store.getConversationContext(contact.chatId);
      const personalizedText = await this.deps.composer.personalizeForContact(
        contact,
        input.richContent.messageGoal || input.goal,
        { kind: input.richContent.kind, history, summaries: this.deps.store.getConversationSummaries(contact.chatId), brandContext, brief: input.richContent.brief, requireAI: input.richContent.compositionMode === 'conversation', templateOnly: input.richContent.compositionMode === 'template', signal: input.signal }
      );
      const templateVariableValues = {
        ...input.richContent.templateVariableValues,
        ...input.templateVariableValuesByChatId?.[contact.chatId],
      };
      composedRecipients.push({
        chatId: contact.chatId,
        contactName: contact.name,
        phoneNumber: contact.phoneNumber,
        personalizedText,
        richContent: { ...input.richContent, messageGoal: personalizedText, ...(Object.keys(templateVariableValues).length ? { templateVariableValues } : {}), personalization: {nameSource: contact.nameSource ?? "unknown", historyCount: history.length, brandSources: brandContext.length, nameConfidence: contact.nameConfidence, lastSnippet: contact.lastSnippet} },
        status: initialRecipientStatus,
      });
    }

    if (input.signal?.aborted) throw new Error("Generation cancelled");
    const stillEligible = this.deps.store.findEligibleAudience({...resolvedFilter, chatIds: contacts.map(contact => contact.chatId), limit: 500}, this.now());
    if (stillEligible.length !== contacts.length) throw new Error('Audience changed during generation');
    // Atomic: parent campaign and recipients validate and commit together, so a
    // rejected config or a recipient-write failure leaves zero rows behind.
    const { campaign, recipients } = this.deps.store.createCampaignWithRecipients({
      name: input.name.trim() || 'Smart Broadcast',
      goal: input.goal.trim() || input.richContent.messageGoal,
      transport,
      approvalMode,
      status: approvalMode === 'autonomous' ? 'approved' : 'draft',
      audienceFilter: resolvedFilter,
      richContent: input.richContent,
      followUp,
      pacing,
      createdBy: input.createdBy ?? 'owner',
    }, composedRecipients);
    const summary: BroadcastCampaignSummary = {
      ...campaign,
      stats: this.deps.store.getCampaignStats(campaign.id),
    };
    this.deps.publish?.('broadcast_updated', summary);

    if (approvalMode === 'autonomous' && recipients.length > 0) {
      this.launchDispatch(campaign.id);
    }

    return { campaign: summary, recipients };
  }

  async regenerateDraft(campaignId: string, recipientId: string, nameOverride?: string, signal?: AbortSignal): Promise<BroadcastRecipient> {
    const campaign = this.deps.store.getCampaign(campaignId);
    const recipient = this.deps.store.getRecipient(recipientId);
    if (!campaign || campaign.status !== 'draft' || !recipient || recipient.campaignId !== campaignId ||
      !['draft','approved','skipped'].includes(recipient.status)) throw new Error('Draft not editable');
    const contact = this.deps.store.findEligibleAudience({chatIds:[recipient.chatId]},this.now())[0];
    if (!contact) throw new Error('Contact no longer eligible');
    const name = nameOverride?.trim();
    if (name !== undefined && (!/^[\p{L}\p{M}][\p{L}\p{M}\s.'’-]{0,79}$/u.test(name) || scrubCredentials(name) !== name)) throw new Error('Invalid contact name');
    const history = this.deps.store.getConversationContext(recipient.chatId);
    const brandContext = campaign.richContent.brief?.useBrandKnowledge ? await this.deps.composer.getBrandContext(campaign.goal) : [];
    const text = await this.deps.composer.personalizeForContact({...contact,name:name ?? contact.name},campaign.richContent.messageGoal,{
      kind:campaign.richContent.kind, history, summaries:this.deps.store.getConversationSummaries(recipient.chatId), brandContext,
      brief:campaign.richContent.brief, requireAI:true, signal,
    });
    if (signal?.aborted || !this.deps.store.findEligibleAudience({chatIds:[recipient.chatId]},this.now()).length) throw new Error('Draft generation cancelled or contact no longer eligible');
    const updated = this.deps.store.replaceDraft(recipient,text,name ?? contact.name,{...recipient.richContent,messageGoal:text,personalization:{
      nameSource:name ? 'operator' : contact.nameSource ?? 'unknown',historyCount:history.length,brandSources:brandContext.length,lastSnippet:contact.lastSnippet,
    }});
    if (!updated) throw new Error('Draft changed during generation');
    this.deps.publish?.('broadcast_recipient_updated',updated);
    this.publishCampaign(campaignId);
    return updated;
  }

  approveCampaign(campaignId: string): BroadcastCampaignSummary | null {
    const campaign = this.deps.store.getCampaign(campaignId);
    if (!campaign) return null;
    if (campaign.status === 'cancelled' || campaign.status === 'completed') {
      return { ...campaign, stats: this.deps.store.getCampaignStats(campaignId) };
    }
    if (campaign.status === 'running' || campaign.status === 'approved') {
      // Idempotent retry: the campaign already left draft review. Never rewrite its
      // status, timestamps, or recipient approvals here. Ensure a dispatch owns it:
      // a no-op while one is active, a resume after an interrupted dispatch.
      this.launchDispatch(campaignId);
      const latest = this.deps.store.getCampaign(campaignId) ?? campaign;
      return { ...latest, stats: this.deps.store.getCampaignStats(campaignId) };
    }
    if (campaign.richContent.compositionMode && this.deps.store.getCampaignStats(campaignId).draft > 0) return null;
    this.deps.store.approveAllDraftRecipients(campaignId);
    const updated = this.deps.store.updateCampaignStatus(campaignId, 'approved', {startedAt: this.now()}) ?? campaign;
    const summary: BroadcastCampaignSummary = {
      ...updated,
      stats: this.deps.store.getCampaignStats(campaignId),
    };
    this.deps.publish?.('broadcast_updated', summary);
    this.launchDispatch(campaignId);
    return summary;
  }

  pauseCampaign(campaignId: string): BroadcastCampaignSummary | null {
    const current = this.deps.store.getCampaign(campaignId);
    if (!current || !['running','approved'].includes(current.status)) return null;
    const updated = this.deps.store.updateCampaignStatus(campaignId, 'paused');
    if (!updated) return null;
    const summary: BroadcastCampaignSummary = {
      ...updated,
      stats: this.deps.store.getCampaignStats(campaignId),
    };
    this.deps.publish?.('broadcast_updated', summary);
    return summary;
  }

  cancelCampaign(campaignId: string): BroadcastCampaignSummary | null {
    const current = this.deps.store.getCampaign(campaignId);
    if (!current || ['completed','cancelled'].includes(current.status)) return null;
    const updated = this.deps.store.updateCampaignStatus(campaignId, 'cancelled', { completedAt: this.now() });
    if (!updated) return null;
    const summary: BroadcastCampaignSummary = {
      ...updated,
      stats: this.deps.store.getCampaignStats(campaignId),
    };
    this.deps.publish?.('broadcast_updated', summary);
    return summary;
  }

  private launchDispatch(campaignId: string): void {
    if (this.activeDispatches.has(campaignId)) return;
    this.startDispatchInBackground(campaignId).catch((error: unknown) => {
      logEvent('error', 'broadcast_dispatch_interrupted', {
        campaignId,
        error: describeErrorDetail(error),
      });
    });
  }

  startDispatchInBackground(campaignId: string): Promise<void> {
    const existing = this.activeDispatches.get(campaignId);
    if (existing) return existing;
    const task = this.dispatchCampaign(campaignId).finally(() => {
      this.activeDispatches.delete(campaignId);
    });
    this.activeDispatches.set(campaignId, task);
    return task;
  }

  async dispatchCampaign(campaignId: string): Promise<void> {
    const initial = this.deps.store.getCampaign(campaignId);
    if (!initial || !['approved','running'].includes(initial.status)) {
      return;
    }

    this.deps.store.updateCampaignStatus(campaignId, 'running', { startedAt: this.now() });
    this.publishCampaign(campaignId);

    const recipients = this.deps.store.listRecipients(campaignId).filter((r) => r.status === 'approved');

    for (let i = 0; i < recipients.length; i++) {
      const latestCampaign = this.deps.store.getCampaign(campaignId);
      if (!latestCampaign || latestCampaign.status === 'paused' || latestCampaign.status === 'cancelled') {
        return;
      }

      const recipient = recipients[i];
      if (!recipient) continue;
      if (this.deps.store.isOptedOut(recipient.chatId)) {
        const opted = this.deps.store.updateRecipientDelivery(recipient.id, { status: 'opted_out', nextFollowUpAt: null });
        if (opted) this.deps.publish?.('broadcast_recipient_updated', opted);
        continue;
      }

      // #493: dispatch-time recheck beside the opt-out check. The verdict
      // may have flipped since campaign creation (deregistration, stale
      // cache refresh); only a proven not-on-WhatsApp skips, with the
      // reason surfaced on the recipient.
      const verificationSkip = await this.verificationSkipReason(recipient.chatId, latestCampaign.transport);
      if (verificationSkip) {
        const skipped = this.deps.store.updateRecipientDelivery(recipient.id, { status: 'skipped', error: verificationSkip, nextFollowUpAt: null });
        if (skipped) this.deps.publish?.('broadcast_recipient_updated', skipped);
        continue;
      }

      if (latestCampaign.pacing.maxWindowMinutes !== undefined && latestCampaign.startedAt !== undefined && this.now() >= latestCampaign.startedAt + latestCampaign.pacing.maxWindowMinutes * 60000) {
        this.deps.store.updateCampaignStatus(campaignId, 'cancelled', {completedAt:this.now()});
        this.publishCampaign(campaignId);
        return;
      }
      if (!this.deps.store.findEligibleAudience({chatIds: [recipient.chatId], skipActiveHours: latestCampaign.audienceFilter.skipActiveHours}, this.now()).length) {
        this.deps.store.updateRecipientDelivery(recipient.id, {status: 'skipped', error: 'Contact no longer eligible'});
        continue;
      }
      if (this.resolveTransport(latestCampaign.transport) === 'baileys' && this.deps.whatsappClient?.getState().state !== 'connected') {
        this.deps.store.updateCampaignStatus(campaignId, 'paused');
        this.publishCampaign(campaignId);
        return;
      }
      if (isWithinQuietHours(latestCampaign.pacing, this.now())) {
        this.deps.store.updateCampaignStatus(campaignId, 'paused');
        this.publishCampaign(campaignId);
        return;
      }

      // #417: the template lifecycle can change mid-campaign (a webhook
      // pause, a re-sync). Pause with recipients intact instead of burning
      // them on sends Meta will reject; approving again resumes dispatch.
      if (this.resolveTransport(latestCampaign.transport) === 'meta-cloud' &&
          (recipient.richContent.kind === 'template' || recipient.richContent.templateName)) {
        const blockReason = this.templateBlockReason(recipient.richContent);
        if (blockReason) {
          logEvent('warn', 'broadcast_template_gate_paused', { campaignId, reason: blockReason });
          this.deps.store.updateCampaignStatus(campaignId, 'paused');
          this.publishCampaign(campaignId);
          return;
        }
      }

      // #257: Baileys campaign sends count against the number's outbound
      // budget. A budget/pause hold pauses the campaign with recipients
      // intact (resuming dispatch continues where it stopped); a cold
      // eligibility refusal skips the recipient with the reason recorded.
      if (this.deps.outboundGate && this.resolveTransport(latestCampaign.transport) === 'baileys') {
        const admission = this.deps.outboundGate.admit({
          accountKey: BAILEYS_ACCOUNT_KEY,
          intentKey: `broadcast:${recipient.id}`,
          chatId: recipient.chatId,
          sendClass: 'initiated',
          now: this.now(),
        });
        if (admission.decision === 'hold') {
          logEvent('warn', 'broadcast_outbound_gate_paused', { campaignId, reason: admission.reason });
          this.deps.store.updateCampaignStatus(campaignId, 'paused');
          this.publishCampaign(campaignId);
          return;
        }
        if (admission.decision === 'refuse') {
          const skipped = this.deps.store.updateRecipientDelivery(recipient.id, {
            status: 'skipped',
            error: 'Outbound budget gate: contact has no prior inbound history or opt-in (cold outreach is off).',
          });
          if (skipped) this.deps.publish?.('broadcast_recipient_updated', skipped);
          continue;
        }
      }

      if (!this.deps.store.claimRecipient(recipient.id)) continue;
      let sent: { messageId: string; transportUsed: 'baileys' | 'meta-cloud' } | null = null;
      try {
        sent = await this.sendToRecipient(latestCampaign, recipient, recipient.personalizedText, recipient.richContent);
      } catch (err) {
        // #413: a classified Meta failure decides the recipient's fate. A proven
        // rejection that may succeed later re-queues the recipient and pauses
        // the campaign (never hammer a throttled tier recipient by recipient);
        // an ambiguous outcome keeps the recipient queued for operator
        // reconciliation instead of claiming a failure that may have sent;
        // permanent rejections and non-Meta failures fail as before. Error
        // text is the scrubbed classifier summary, never a raw provider body.
        const errorMsg = err instanceof Error ? err.message : String(err);
        const metaError = err instanceof MetaCloudTransportError || err instanceof MetaCloudNotSentError
          ? err.metaError : undefined;
        const decision = metaError
          ? metaRetryDecision(metaError, err instanceof MetaCloudNotSentError ? 'pre_send' : 'send')
          : undefined;
        if (decision?.action === 'retry') {
          const requeued = this.deps.store.updateRecipientDelivery(recipient.id, {
            status: this.deps.store.isOptedOut(recipient.chatId) ? 'opted_out' : 'approved',
            error: `${errorMsg} The campaign paused; this recipient retries when it resumes.`,
          });
          if (requeued) this.deps.publish?.('broadcast_recipient_updated', requeued);
          this.deps.store.updateCampaignStatus(campaignId, 'paused');
          this.publishCampaign(campaignId);
        } else if (decision?.action === 'hold_uncertain' || (!decision && err instanceof MetaCloudTransportError)) {
          const held = this.deps.store.updateRecipientDelivery(recipient.id, {
            status: 'queued',
            error: 'Meta acceptance could not be confirmed for this recipient. Verify in WhatsApp Manager before resending; resending blindly can duplicate the message.',
          });
          if (held) this.deps.publish?.('broadcast_recipient_updated', held);
          this.publishCampaign(campaignId);
        } else {
          const failed = this.deps.store.updateRecipientDelivery(recipient.id, {
            status: this.deps.store.isOptedOut(recipient.chatId) ? 'opted_out' : 'failed',
            error: errorMsg,
          });
          if (failed) this.deps.publish?.('broadcast_recipient_updated', failed);
          this.publishCampaign(campaignId);
        }
      }

      if (sent) {
        // #257: count the accepted campaign send against the number budget.
        if (this.deps.outboundGate && sent.transportUsed === 'baileys') {
          this.deps.outboundGate.recordDispatch({
            accountKey: BAILEYS_ACCOUNT_KEY,
            intentKey: `broadcast:${recipient.id}`,
            chatId: recipient.chatId,
            sendClass: 'initiated',
            now: this.now(),
          });
        }
        // Transport accepted the message: delivery is confirmed from here on.
        // Persist the confirmed state first, then run local bookkeeping in its own
        // guard so a history/notification failure can never downgrade it.
        try {
          const delivered = this.deps.store.updateRecipientDelivery(recipient.id, {
            status: this.deps.store.isOptedOut(recipient.chatId) ? 'opted_out' : 'sent',
            transportUsed: sent.transportUsed,
            providerMessageId: sent.messageId,
            sentAt: this.now(),
            error: null,
          });
          if (delivered) this.deps.publish?.('broadcast_recipient_updated', delivered);
        } catch (err) {
          logEvent('error', 'broadcast_reconciliation_failed', {
            campaignId,
            recipientId: recipient.id,
            error: describeErrorDetail(err),
          });
        }

        try {
          this.deps.memoryStore.addMessage({
            id: sent.messageId || randomUUID(),
            chatId: recipient.chatId,
            sender: 'me',
            text: recipient.personalizedText,
            timestamp: this.now(),
            isFromMe: true,
            type: recipient.richContent.kind === 'voice_note' ? 'audio' : recipient.richContent.kind === 'image' ? 'image' : recipient.richContent.kind === 'video' ? 'video' : recipient.richContent.kind === 'document' ? 'document' : 'text',
            status: 'sent',
          });
        } catch (err) {
          logEvent('error', 'broadcast_reconciliation_failed', {
            campaignId,
            recipientId: recipient.id,
            error: describeErrorDetail(err),
          });
        }

        this.publishCampaign(campaignId);
      }

      if (i < recipients.length - 1 && latestCampaign.pacing.maxDelayMs > 0) {
        const span = Math.max(0, latestCampaign.pacing.maxDelayMs - latestCampaign.pacing.minDelayMs);
        const delay = latestCampaign.pacing.minDelayMs + Math.floor(Math.random() * (span + 1));
        if (delay > 0) await this.sleep(delay);
      }
    }

    const finalCampaign = this.deps.store.getCampaign(campaignId);
    if (finalCampaign && finalCampaign.status === 'running') {
      const uncertain = this.deps.store.getCampaignStats(campaignId).queued > 0;
      this.deps.store.updateCampaignStatus(campaignId, uncertain ? 'paused' : 'completed', uncertain ? undefined : { completedAt: this.now() });
      this.publishCampaign(campaignId);
    }
  }

  /**
   * #493: the surfaced skip reason when this recipient is proven
   * not-on-WhatsApp for a Baileys-bound campaign, else undefined. Unknown
   * verdicts and Meta-bound campaigns never skip (fail-safe / server-side
   * validation).
   */
  private async verificationSkipReason(chatId: string, transport: BroadcastTransport): Promise<string | undefined> {
    const verification = this.deps.verification;
    if (!verification) return undefined;
    let resolved: 'baileys' | 'meta-cloud';
    try {
      resolved = this.resolveTransport(transport);
    } catch {
      return undefined;
    }
    if (resolved !== 'baileys') return undefined;
    const decision = await verification.check(chatId);
    return decision.status === 'not_on_whatsapp' ? notOnWhatsAppError(decision) : undefined;
  }

  private resolveTransport(preferred: BroadcastTransport): 'baileys' | 'meta-cloud' {
    if (preferred === 'baileys' || preferred === 'meta-cloud') return preferred;
    if (this.deps.defaultTransport) return this.deps.defaultTransport;
    if (this.deps.whatsappClient) return 'baileys';
    if (this.deps.metaClient) return 'meta-cloud';
    throw new Error('No WhatsApp transport is configured');
  }

  private mediaGuardOptions(): { allowPrivate: boolean; lookupImpl?: DnsLookup; fetchImpl?: typeof fetch } {
    return {
      allowPrivate: this.deps.mediaAllowPrivate ?? process.env.NODE_ENV === 'test',
      lookupImpl: this.deps.mediaLookupImpl,
      fetchImpl: this.deps.mediaFetchImpl,
    };
  }

  /** Fail fast at campaign creation: media links must be public HTTPS without credentials. */
  private assertMediaUrlLiteral(url: string | undefined): void {
    if (!url) return;
    const check = checkOutboundUrl(url, { allowPrivate: this.mediaGuardOptions().allowPrivate });
    if (!check.ok) throw new Error(`Broadcast media URL rejected: ${check.message}`);
  }

  /** Send-time DNS deliverability check for media links handed to Meta (Meta resolves independently). */
  private async assertMediaUrlDeliverable(url: string): Promise<void> {
    const { allowPrivate, lookupImpl } = this.mediaGuardOptions();
    const check = await checkOutboundUrlDeliverable(url, { allowPrivate, lookupImpl });
    if (!check.ok) throw new Error(`Broadcast media URL rejected: ${check.message}`);
  }

  private async resolveMediaBuffer(content: BroadcastRichContent): Promise<Buffer> {
    if (content.mediaBase64) {
      const cleaned = content.mediaBase64.includes(',') ? (content.mediaBase64.split(',')[1] ?? '') : content.mediaBase64;
      return Buffer.from(cleaned, 'base64');
    }
    if (content.mediaUrl) {
      // The media URL is caller/agent-influenced and this server fetches
      // it: run the SSRF guard (public HTTPS, DNS-validated, pinned
      // connect, bounded cross-origin GET redirects re-validated per
      // hop) and enforce the size cap during transfer, not after.
      const { allowPrivate, lookupImpl, fetchImpl } = this.mediaGuardOptions();
      const res = await guardedFetch(
        content.mediaUrl,
        { method: 'GET', headers: { Accept: '*/*' } },
        {
          surface: 'broadcast-media',
          allowPrivate,
          lookupImpl,
          fetchImpl,
          redirectPolicy: 'media',
          maxRedirects: 5,
          timeoutMs: 15_000,
        },
      );
      if (!res.ok) throw new Error(`Failed to fetch media URL: ${res.message}`);
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Failed to fetch media URL (HTTP ${res.status})`);
      }
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_MEDIA_FETCH_BYTES) {
        throw new Error('Media exceeds 16 MB limit');
      }
      try {
        return await readBodyCapped(res.body, MAX_MEDIA_FETCH_BYTES);
      } catch {
        throw new Error('Media exceeds 16 MB limit');
      }
    }
    throw new Error('Rich media requires mediaBase64 or mediaUrl');
  }

  private assertStudioSendAllowed(campaign: BroadcastCampaign, recipient: BroadcastRecipient): void {
    if (!campaign.richContent.compositionMode) return;
    const current = this.deps.store.getCampaign(campaign.id);
    if (!current || current.status !== 'running' || this.deps.store.isOptedOut(recipient.chatId) ||
        !this.deps.store.findEligibleAudience({chatIds:[recipient.chatId],skipActiveHours:campaign.audienceFilter.skipActiveHours},this.now()).length ||
        isWithinQuietHours(current.pacing,this.now()) ||
        (current.startedAt !== undefined && current.pacing.maxWindowMinutes !== undefined && this.now() >= current.startedAt + current.pacing.maxWindowMinutes * 60000) ||
        this.deps.whatsappClient?.getState().state !== 'connected') throw new Error('Send preconditions changed');
  }

  private async sendToRecipient(
    campaign: BroadcastCampaign,
    recipient: BroadcastRecipient,
    text: string,
    richContent: BroadcastRichContent
  ): Promise<{ messageId: string; transportUsed: 'baileys' | 'meta-cloud' }> {
    const transportUsed = this.resolveTransport(campaign.transport);

    if (transportUsed === 'baileys') {
      const wa = this.deps.whatsappClient;
      if (!wa) throw new Error('Baileys transport is not available');

      if (richContent.kind === 'image' || richContent.kind === 'video' || richContent.kind === 'document') {
        const buffer = await this.resolveMediaBuffer(richContent);
        const mediaPayload =
          richContent.kind === 'image'
            ? { kind: 'image' as const, buffer, caption: text, mimetype: richContent.mimeType }
            : richContent.kind === 'video'
            ? { kind: 'video' as const, buffer, caption: text, mimetype: richContent.mimeType }
            : {
                kind: 'document' as const,
                buffer,
                fileName: richContent.fileName || 'attachment.pdf',
                mimetype: richContent.mimeType || 'application/pdf',
                caption: text,
              };
        this.assertStudioSendAllowed(campaign, recipient);
        const res = await wa.sendRichMedia(recipient.chatId, mediaPayload);
        return { messageId: res.messageId, transportUsed };
      }

      if (richContent.kind === 'voice_note' && !this.deps.voiceSynthesizer?.available) throw new Error(this.deps.voiceSynthesizer?.unavailableReason ?? 'Voice synthesis unavailable');
      if (richContent.kind === 'voice_note' && this.deps.voiceSynthesizer) {
        const audio = await this.deps.voiceSynthesizer.synthesizeVoice(text, this.deps.voiceName?.(recipient.chatId) ?? 'Kore');
        this.assertStudioSendAllowed(campaign, recipient);
        const res = await wa.sendVoiceNote(recipient.chatId, audio);
        return { messageId: res.messageId, transportUsed };
      }

      this.assertStudioSendAllowed(campaign, recipient);
      const res = await wa.sendMessage(recipient.chatId, text);
      return { messageId: res.messageId, transportUsed };
    }

    const meta = this.deps.metaClient;
    if (!meta) throw new Error('Meta Cloud API transport is not available');

    const audience = this.deps.store.findEligibleAudience({ chatIds: [recipient.chatId], excludeOptedOut: false }, this.now())[0];
    const lastInboundAtMs = audience?.lastInboundAtMs ?? 0;
    const within24h = lastInboundAtMs > 0 && this.now() - lastInboundAtMs < SERVICE_WINDOW_MS;

    if (richContent.kind === 'template' || !within24h) {
      if (!richContent.templateName) {
        throw new Error('Meta Cloud outside-24h broadcast requires an approved templateName');
      }
      // #417: re-check the lifecycle at send time (follow-ups reach here
      // without the dispatch loop's gate).
      const blockReason = this.templateBlockReason(richContent);
      if (blockReason) throw new Error(blockReason);
      const synced = this.syncedTemplate(richContent);
      const contact = {
        name: audience?.name ?? recipient.contactName,
        phoneNumber: audience?.phoneNumber ?? recipient.phoneNumber,
        stage: audience?.stage,
        chatId: recipient.chatId,
      };
      const components: MetaCloudTemplateComponent[] = [];
      const syncedHeaderMedia: 'image' | 'video' | 'document' | undefined =
        synced?.headerFormat === 'IMAGE' ? 'image'
          : synced?.headerFormat === 'VIDEO' ? 'video'
            : synced?.headerFormat === 'DOCUMENT' ? 'document'
              : undefined;
      const headerMediaType = richContent.templateHeaderMediaType ?? syncedHeaderMedia;
      if (headerMediaType && richContent.templateHeaderMediaUrl) {
        await this.assertMediaUrlDeliverable(richContent.templateHeaderMediaUrl);
        const headerParam =
          headerMediaType === 'image'
            ? { type: 'image' as const, image: { link: richContent.templateHeaderMediaUrl } }
            : headerMediaType === 'video'
              ? { type: 'video' as const, video: { link: richContent.templateHeaderMediaUrl } }
              : { type: 'document' as const, document: { link: richContent.templateHeaderMediaUrl } };
        components.push({
          type: 'header',
          parameters: [headerParam],
        });
      } else if (syncedHeaderMedia) {
        throw new Error(`Meta template "${richContent.templateName}" header requires ${syncedHeaderMedia} media (templateHeaderMediaUrl)`);
      }
      if (richContent.templateHeaderVariable) {
        const headerParameter = resolveTemplateHeaderParameter({
          binding: richContent.templateHeaderVariable,
          contact,
          explicitValues: richContent.templateVariableValues,
        });
        components.push({ type: 'header', parameters: [{ type: 'text', text: headerParameter }] });
      } else if (synced?.headerFormat === 'TEXT' && (synced.headerVariableCount ?? 0) > 0) {
        throw new Error(`Meta template "${richContent.templateName}" header requires a {{1}} variable; set templateHeaderVariable`);
      }
      const effectiveBody = richContent.templateBody ?? synced?.bodyText;
      if (richContent.templateVariables === undefined && richContent.templateBody === undefined &&
          synced?.bodyVariableCount !== undefined) {
        // Legacy campaigns against a synced template: the synced body decides
        // what Meta expects instead of the blind single parameter.
        if (synced.bodyVariableCount > 1) {
          throw new Error(`Meta template "${richContent.templateName}" requires ${synced.bodyVariableCount} body variables; configure templateVariables to bind them`);
        }
        if (synced.bodyVariableCount === 1) {
          if (!text.trim()) throw new Error(`Missing template variable {{1}} for Meta template "${richContent.templateName}"`);
          components.push({ type: 'body', parameters: [{ type: 'text', text: text.slice(0, 1024) }] });
        }
      } else if (richContent.templateVariables !== undefined || effectiveBody !== undefined) {
        // #417 preflight: resolve every ordered {{n}} binding before the
        // network call. A missing variable throws here, so dispatch marks
        // this recipient failed with the variable named and sends nothing.
        const parameters = resolveTemplateBodyParameters({
          bindings: richContent.templateVariables,
          templateBody: effectiveBody,
          contact,
          explicitValues: richContent.templateVariableValues,
        });
        if (parameters.length) {
          components.push({
            type: 'body',
            parameters: parameters.map((parameter) => ({ type: 'text' as const, text: parameter })),
          });
        }
      } else if (text.trim()) {
        components.push({
          type: 'body',
          parameters: [{ type: 'text', text: text.slice(0, 1024) }],
        });
      }
      if (richContent.templateButtons?.length) {
        richContent.templateButtons.forEach((btn, idx) => {
          if (btn.urlOrPayload) {
            const parameter = resolveTemplateButtonParameter({
              value: btn.urlOrPayload,
              contact,
              explicitValues: richContent.templateVariableValues,
            });
            components.push({
              type: 'button',
              sub_type: btn.type,
              index: idx,
              parameters: [
                btn.type === 'url'
                  ? { type: 'text', text: parameter }
                  : { type: 'payload', payload: parameter },
              ],
            });
          }
        });
      }
      const res = await meta.sendTemplate({
        to: recipient.chatId,
        template: {
          name: richContent.templateName,
          languageCode: richContent.templateLanguage || 'en_US',
          ...(components.length ? { components } : {}),
        },
        eligibility: {
          optedInAtMs: audience?.lastMessageAtMs ?? (this.now() - 1000),
          approvedTemplate: true,
        },
      });
      return { messageId: res.messageId, transportUsed };
    }

    if ((richContent.kind === 'image' || richContent.kind === 'video' || richContent.kind === 'document' || richContent.kind === 'voice_note') && richContent.mediaUrl) {
      await this.assertMediaUrlDeliverable(richContent.mediaUrl);
      const kind = richContent.kind === 'voice_note' ? 'audio' : richContent.kind;
      const res = await meta.sendRichMedia({
        to: recipient.chatId,
        kind,
        mediaUrl: richContent.mediaUrl,
        caption: text,
        fileName: richContent.fileName,
        lastInboundAtMs,
      });
      return { messageId: res.messageId, transportUsed };
    }

    const preview = await this.deps.resolveLinkPreview?.(text).catch(() => undefined);
    const res = await meta.sendText({
      to: recipient.chatId,
      text,
      lastInboundAtMs,
      previewUrl: preview?.kind === 'meta_preview',
    });
    return { messageId: res.messageId, transportUsed };
  }

  onMessageReceipt(nativeMessageId: string, status: 'delivered' | 'read'): void {
    const recipient = this.deps.store.findRecipientByProviderMessageId(nativeMessageId);
    if (!recipient || recipient.repliedAt || recipient.status === 'opted_out') return;

    const campaign = this.deps.store.getCampaign(recipient.campaignId);
    const now = this.now();
    let nextFollowUpAt = recipient.nextFollowUpAt ?? null;

    if (campaign?.followUp.enabled && recipient.followUpCount < campaign.followUp.maxFollowUps) {
      const shouldSchedule =
        (campaign.followUp.triggerOn === 'read_no_reply' && status === 'read') ||
        (campaign.followUp.triggerOn === 'delivered_no_reply' && (status === 'delivered' || status === 'read'));
      if (shouldSchedule && !nextFollowUpAt) {
        nextFollowUpAt = now + campaign.followUp.delayMinutes * 60_000;
      }
    }

    const nextStatus =
      recipient.status === 'read' || recipient.status === 'followed_up'
        ? recipient.status
        : status;

    const updated = this.deps.store.updateRecipientDelivery(recipient.id, {
      status: nextStatus,
      ...(status === 'delivered' ? { deliveredAt: now } : {}),
      ...(status === 'read' ? { deliveredAt: recipient.deliveredAt ?? now, readAt: now } : {}),
      nextFollowUpAt,
    });
    if (updated) {
      this.deps.publish?.('broadcast_recipient_updated', updated);
      this.publishCampaign(recipient.campaignId);
    }
  }

  onInboundMessage(chatId: string, text: string): void {
    const now = this.now();
    if (OPT_OUT_PATTERN.test(text)) {
      this.deps.store.markOptOut(chatId, 'inbound_opt_out', now);
      // #257: opt-outs feed the auto-pause spike rule.
      this.deps.outboundGate?.recordSignal({ accountKey: BAILEYS_ACCOUNT_KEY, kind: 'opt_out', chatId, now });
      return;
    }

    // #257: replies feed the low-reply-rate auto-pause rule.
    this.deps.outboundGate?.recordInboundReply(chatId, now);
    const active = this.deps.store.findActiveRecipientsForChat(chatId);
    for (const recipient of active) {
      const updated = this.deps.store.updateRecipientDelivery(recipient.id, {
        status: 'replied',
        repliedAt: now,
        nextFollowUpAt: null,
      });
      if (updated) {
        this.deps.publish?.('broadcast_recipient_updated', updated);
        this.publishCampaign(recipient.campaignId);
      }
    }
  }

  private followUpsRunning = false;

  async tickFollowUps(): Promise<number> {
    if (this.followUpsRunning) return 0;
    this.followUpsRunning = true;
    try { return await this.processFollowUps(); } finally { this.followUpsRunning = false; }
  }

  private async processFollowUps(): Promise<number> {
    const now = this.now();
    const due = this.deps.store.findDueFollowUps(now);
    let processed = 0;

    for (const recipient of due) {
      const campaign = this.deps.store.getCampaign(recipient.campaignId);
      if (!campaign || !campaign.followUp.enabled || recipient.followUpCount >= campaign.followUp.maxFollowUps) {
        this.deps.store.updateRecipientDelivery(recipient.id, { status: recipient.status, nextFollowUpAt: null });
        continue;
      }
      if (this.deps.store.isOptedOut(recipient.chatId)) {
        this.deps.store.updateRecipientDelivery(recipient.id, { status: 'opted_out', nextFollowUpAt: null });
        continue;
      }

      // #493: a number deregistered since the original send must not get
      // the follow-up; the confirmed original delivery stays untouched.
      const followUpSkip = await this.verificationSkipReason(recipient.chatId, campaign.transport);
      if (followUpSkip) {
        this.deps.store.updateRecipientDelivery(recipient.id, {
          status: recipient.status,
          nextFollowUpAt: null,
          error: `Follow-up skipped: ${followUpSkip}`,
        });
        continue;
      }

      const contact = this.deps.store.findEligibleAudience({ chatIds: [recipient.chatId], excludeOptedOut: false }, now)[0] ?? {
        chatId: recipient.chatId,
        name: recipient.contactName,
        phoneNumber: recipient.phoneNumber,
        stage: 'lead',
        facts: [],
        memories: [],
        messageCount: 1,
      };

      const followUpText = await this.deps.composer.personalizeForContact(
        contact,
        `${campaign.followUp.messagePrompt}\nOriginal message: ${recipient.personalizedText}`,
        { isFollowUp: true, history: this.deps.store.getConversationContext(recipient.chatId), templateOnly: campaign.richContent.compositionMode === 'template' }
      );

      // #320: a free-form follow-up brief isn't authoritative scoped pricing or policy.
      // Leave generated commitments to the owner's review path rather than sending them.
      if (campaign.richContent.compositionMode !== 'template') {
        const gate = commercialClaimGate(followUpText);
        if (gate.unverified.length > 0) {
          const current = this.deps.store.getRecipient(recipient.id);
          this.deps.store.updateRecipientDelivery(recipient.id, {
            status: current?.status ?? recipient.status,
            nextFollowUpAt: null,
            error: `Follow-up held by claim gate: ${gate.unverified.join(', ')}`
          });
          continue;
        }
      }

      const latest = this.deps.store.getRecipient(recipient.id);
      const latestCampaign = this.deps.store.getCampaign(campaign.id);
      if (!latest || latest.repliedAt || this.deps.store.isOptedOut(recipient.chatId) || !latestCampaign || !['running','completed'].includes(latestCampaign.status) || isWithinQuietHours(campaign.pacing, this.now()) || !this.deps.store.findEligibleAudience({chatIds:[recipient.chatId]}, this.now()).length) continue;
      if (this.resolveTransport(campaign.transport) === 'baileys' && this.deps.whatsappClient?.getState().state !== 'connected') continue;
      // Clear the due time before crossing the transport boundary; an interrupted send is not replayed.
      this.deps.store.updateRecipientDelivery(recipient.id, {status: latest.status, nextFollowUpAt: null});
      let followUpSent: { messageId: string; transportUsed: 'baileys' | 'meta-cloud' };
      try {
        followUpSent = await this.sendToRecipient(
          campaign,
          recipient,
          followUpText,
          { kind: campaign.richContent.kind === 'template' ? 'template' : 'text', messageGoal: followUpText, templateName: campaign.richContent.templateName, templateLanguage: campaign.richContent.templateLanguage, templateBody: campaign.richContent.templateBody, templateVariables: campaign.richContent.templateVariables, templateVariableValues: recipient.richContent.templateVariableValues, templateHeaderMediaType: campaign.richContent.templateHeaderMediaType, templateHeaderMediaUrl: campaign.richContent.templateHeaderMediaUrl, templateHeaderVariable: campaign.richContent.templateHeaderVariable, templateButtons: campaign.richContent.templateButtons }
        );
      } catch (err) {
        // Transport failure on the follow-up: record it, keep the confirmed
        // original delivery (and any concurrent reply/opt-out) untouched.
        const msg = err instanceof Error ? err.message : String(err);
        const current = this.deps.store.getRecipient(recipient.id);
        const preservedStatus = current && (current.repliedAt || current.status === 'replied' || current.status === 'opted_out' || this.deps.store.isOptedOut(recipient.chatId))
          ? (this.deps.store.isOptedOut(recipient.chatId) ? 'opted_out' : current.status)
          : (current?.status ?? recipient.status);
        this.deps.store.updateRecipientDelivery(recipient.id, {
          status: preservedStatus,
          nextFollowUpAt: null,
          error: `Follow-up failed: ${msg}`,
        });
        continue;
      }

      const nextCount = recipient.followUpCount + 1;
      const currentAfterSend = this.deps.store.getRecipient(recipient.id);
      const interruptedByCustomer = Boolean(
        currentAfterSend?.repliedAt
        || currentAfterSend?.status === 'replied'
        || currentAfterSend?.status === 'opted_out'
        || this.deps.store.isOptedOut(recipient.chatId)
      );
      const scheduleAnother = !interruptedByCustomer && nextCount < campaign.followUp.maxFollowUps
        ? now + campaign.followUp.delayMinutes * 60_000
        : null;
      const nextStatus = interruptedByCustomer
        ? (this.deps.store.isOptedOut(recipient.chatId) ? 'opted_out' : (currentAfterSend?.status ?? 'replied'))
        : 'followed_up';

      const followedUp = this.deps.store.updateRecipientDelivery(recipient.id, {
        status: nextStatus,
        providerMessageId: followUpSent.messageId,
        followUpCount: nextCount,
        nextFollowUpAt: scheduleAnother,
      });
      if (followedUp) this.deps.publish?.('broadcast_recipient_updated', followedUp);

      try {
        this.deps.memoryStore.addMessage({
          id: followUpSent.messageId || randomUUID(),
          chatId: recipient.chatId,
          sender: 'me',
          text: followUpText,
          timestamp: now,
          isFromMe: true,
          type: 'text',
          status: 'sent',
        });
      } catch (err) {
        logEvent('error', 'broadcast_reconciliation_failed', {
          campaignId: campaign.id,
          recipientId: recipient.id,
          error: describeErrorDetail(err),
        });
      }

      this.publishCampaign(campaign.id);
      processed++;
    }

    return processed;
  }

  private publishCampaign(campaignId: string): void {
    const campaign = this.deps.store.getCampaign(campaignId);
    if (!campaign) return;
    this.deps.publish?.('broadcast_updated', {
      ...campaign,
      stats: this.deps.store.getCampaignStats(campaignId),
    });
  }
}
