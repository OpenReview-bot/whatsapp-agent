import type {
  BroadcastCampaign,
  BroadcastPacingConfig,
  BroadcastRecipient,
  BroadcastRichContent,
  BroadcastTransport,
} from '../domain/broadcast-types';
import {
  templateSendBlockReason,
  type MetaTemplateRecord,
} from '../domain/meta-template-lifecycle';
import {
  isTemplateVariableValuesByChatId,
  validateTemplateVariableCount,
  validateTemplateVariableValues,
} from '../domain/template-variables';
import {
  checkOutboundUrl,
  checkOutboundUrlDeliverable,
  guardedFetch,
  readBodyCapped,
  type DnsLookup,
} from '../security/ssrf-guard';
import type { VerificationDecision } from '../domain/whatsapp-verification';
import type { BroadcastOrchestratorDeps, CreateBroadcastInput } from './broadcast-orchestrator';

export const MAX_MEDIA_FETCH_BYTES = 16 * 1024 * 1024;

/** #493: the operator-facing skip reason for a proven not-on-WhatsApp verdict. */
export function notOnWhatsAppError(decision: VerificationDecision): string {
  const verifiedAt = decision.checkedAt !== undefined
    ? ` (verified ${new Date(decision.checkedAt).toISOString()})`
    : '';
  return `Not on WhatsApp: this number is not registered on WhatsApp${verifiedAt}. Recheck from verification settings if the number registers.`;
}

export function isWithinQuietHours(pacing: BroadcastPacingConfig, now: number): boolean {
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

/* #270: transport, Meta template, verification and media checks for BroadcastOrchestrator, split
 * out of broadcast-orchestrator.ts. They take the orchestrator's deps in place of this. */

export function syncedTemplate(deps: BroadcastOrchestratorDeps, richContent: BroadcastRichContent): MetaTemplateRecord | undefined {
  if (!deps.templateStore || !richContent.templateName) return undefined;
  return deps.templateStore.getTemplate(richContent.templateName, richContent.templateLanguage || 'en_US');
}

/** Why this campaign's template may not dispatch now, or null when it may. */
export function templateBlockReason(deps: BroadcastOrchestratorDeps, richContent: BroadcastRichContent): string | null {
  if (!deps.templateStore || !richContent.templateName) return null;
  return templateSendBlockReason(
    syncedTemplate(deps, richContent), deps.templateStore.getSyncState(), richContent.templateName
  );
}

export function campaignUsesMeta(deps: BroadcastOrchestratorDeps, input: CreateBroadcastInput): boolean {
  const transport = input.transport ?? 'auto';
  if (transport === 'meta-cloud') return true;
  if (transport === 'baileys') return false;
  try {
    return resolveTransport(deps, 'auto') === 'meta-cloud';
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
export function preflightTemplateCampaign(deps: BroadcastOrchestratorDeps, input: CreateBroadcastInput): void {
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
  if (!richContent.templateName || !campaignUsesMeta(deps, input)) return;
  const blockReason = templateBlockReason(deps, richContent);
  if (blockReason) throw new Error(blockReason);
  const synced = syncedTemplate(deps, richContent);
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

/**
 * #493: the surfaced skip reason when this recipient is proven
 * not-on-WhatsApp for a Baileys-bound campaign, else undefined. Unknown
 * verdicts and Meta-bound campaigns never skip (fail-safe / server-side
 * validation).
 */
export async function verificationSkipReason(deps: BroadcastOrchestratorDeps, chatId: string, transport: BroadcastTransport): Promise<string | undefined> {
  const verification = deps.verification;
  if (!verification) return undefined;
  let resolved: 'baileys' | 'meta-cloud';
  try {
    resolved = resolveTransport(deps, transport);
  } catch {
    return undefined;
  }
  if (resolved !== 'baileys') return undefined;
  const decision = await verification.check(chatId);
  return decision.status === 'not_on_whatsapp' ? notOnWhatsAppError(decision) : undefined;
}

export function resolveTransport(deps: BroadcastOrchestratorDeps, preferred: BroadcastTransport): 'baileys' | 'meta-cloud' {
  if (preferred === 'baileys' || preferred === 'meta-cloud') return preferred;
  if (deps.defaultTransport) return deps.defaultTransport;
  if (deps.whatsappClient) return 'baileys';
  if (deps.metaClient) return 'meta-cloud';
  throw new Error('No WhatsApp transport is configured');
}

export function mediaGuardOptions(deps: BroadcastOrchestratorDeps): { allowPrivate: boolean; lookupImpl?: DnsLookup; fetchImpl?: typeof fetch } {
  return {
    allowPrivate: deps.mediaAllowPrivate ?? process.env.NODE_ENV === 'test',
    lookupImpl: deps.mediaLookupImpl,
    fetchImpl: deps.mediaFetchImpl,
  };
}

/** Fail fast at campaign creation: media links must be public HTTPS without credentials. */
export function assertMediaUrlLiteral(deps: BroadcastOrchestratorDeps, url: string | undefined): void {
  if (!url) return;
  const check = checkOutboundUrl(url, { allowPrivate: mediaGuardOptions(deps).allowPrivate });
  if (!check.ok) throw new Error(`Broadcast media URL rejected: ${check.message}`);
}

/** Send-time DNS deliverability check for media links handed to Meta (Meta resolves independently). */
export async function assertMediaUrlDeliverable(deps: BroadcastOrchestratorDeps, url: string): Promise<void> {
  const { allowPrivate, lookupImpl } = mediaGuardOptions(deps);
  const check = await checkOutboundUrlDeliverable(url, { allowPrivate, lookupImpl });
  if (!check.ok) throw new Error(`Broadcast media URL rejected: ${check.message}`);
}

export async function resolveMediaBuffer(deps: BroadcastOrchestratorDeps, content: BroadcastRichContent): Promise<Buffer> {
  if (content.mediaBase64) {
    const cleaned = content.mediaBase64.includes(',') ? (content.mediaBase64.split(',')[1] ?? '') : content.mediaBase64;
    return Buffer.from(cleaned, 'base64');
  }
  if (content.mediaUrl) {
    // The media URL is caller/agent-influenced and this server fetches
    // it: run the SSRF guard (public HTTPS, DNS-validated, pinned
    // connect, bounded cross-origin GET redirects re-validated per
    // hop) and enforce the size cap during transfer, not after.
    const { allowPrivate, lookupImpl, fetchImpl } = mediaGuardOptions(deps);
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

export function assertStudioSendAllowed(deps: BroadcastOrchestratorDeps, now: () => number, campaign: BroadcastCampaign, recipient: BroadcastRecipient): void {
  if (!campaign.richContent.compositionMode) return;
  const current = deps.store.getCampaign(campaign.id);
  if (!current || current.status !== 'running' || deps.store.isOptedOut(recipient.chatId) ||
      !deps.store.findEligibleAudience({chatIds:[recipient.chatId],skipActiveHours:campaign.audienceFilter.skipActiveHours},now()).length ||
      isWithinQuietHours(current.pacing,now()) ||
      (current.startedAt !== undefined && current.pacing.maxWindowMinutes !== undefined && now() >= current.startedAt + current.pacing.maxWindowMinutes * 60000) ||
      deps.whatsappClient?.getState().state !== 'connected') throw new Error('Send preconditions changed');
}
