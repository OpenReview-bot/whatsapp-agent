import { decodeAssistantSettings, replyDelayRangeError } from '../../domain/assistant-settings';
import { releasePairingLease, takePairingLease } from '../../accounts/pairing-gate';
import { BAILEYS_ACCOUNT_KEY, OutboundGate, outboundPolicyFromPersona } from '../../domain/outbound-budget';
import { campaignReplyRatesFor } from '../../domain/broadcast-store';
import { CLONE_CONSENT_MAX_BYTES, CLONE_SOURCE_MAX_BYTES, isDesignedVoiceId, isVoiceDonorRosterLink } from '../../domain/designed-voices';
import {
  cloneVoiceLifecycle,
  deleteDesignedVoiceLifecycle,
  eraseRetainedSamplesLifecycle,
  listDesignedVoices,
  recloneDesignedVoiceLifecycle,
  renameDesignedVoiceLifecycle,
  revokeDesignedVoiceLifecycle,
} from '../../ai/designed-voice-lifecycle';
import { RECYCLE_WINDOW_MS } from '../../transport/mute-signal';
import type { ChatMessage } from '../../domain/types';
import {
  type McpToolDefinition,
  optionalBoolean,
  optionalRecord,
  optionalString,
  requireService,
  requiredString,
} from '../tool-registry';

/** #257: the live gate when the delivery service carries one, else a store-backed view of the same durable state. */
const outboundGateFor = (ctx: Parameters<McpToolDefinition['handler']>[1]): OutboundGate =>
  ctx.getDelivery().outboundGateRef() ?? new OutboundGate({
    store: ctx.memoryStore.getOutboundBudgetStore(),
    policy: () => outboundPolicyFromPersona(ctx.moderatorAgent.getPersona()),
    hasPriorInbound: (chatId) => ctx.memoryStore.getMessages(chatId, 100).some((message) => !message.isFromMe),
    campaignReplyRates: campaignReplyRatesFor(ctx.memoryStore.getBroadcastStore()),
  });

/** #258 slice 13: strict base64 decode for cloning samples, bounded before WAV validation. */
function decodeCloneSample(value: unknown, label: string, maxBytes: number): Buffer {
  const encoded = requiredString(value, label);
  if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error(`${label} must be base64-encoded WAV audio`);
  }
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.length > maxBytes) throw new Error(`${label} exceeds the cloning sample size cap`);
  return decoded;
}

export const settingsTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_get_outbound_health',
    description: 'Get the number-health read model: on Baileys, outbound budget remaining per minute/hour/day, warm-up day and effective budgets, pause state, last refusal and held-send count. On Meta Cloud the number is governed by Meta messaging tiers, so the view adds metaTier: the tier Meta reports, distinct chats started in 24 hours, and what remains.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const account = ctx.outboundAccount?.() ?? { accountKey: BAILEYS_ACCOUNT_KEY };
      return { outbound: outboundGateFor(ctx).health(account.accountKey, undefined, account.metaTier) };
    },
  },
  {
    name: 'whatsapp_pause_outbound',
    description: 'Pause agent-initiated (proactive) sends on the Baileys number. Customer replies keep flowing; held initiated sends resume when outbound is resumed. Returns the updated number health.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const gate = outboundGateFor(ctx);
      gate.pause(BAILEYS_ACCOUNT_KEY, 'manual', 'owner');
      return { outbound: gate.health(BAILEYS_ACCOUNT_KEY) };
    },
  },
  {
    name: 'whatsapp_resume_outbound',
    description: 'Resume agent-initiated sends on the Baileys number after a manual or automatic pause, and dispatch held sends that are due. Returns the updated number health.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const gate = outboundGateFor(ctx);
      gate.resume(BAILEYS_ACCOUNT_KEY, 'owner');
      await ctx.getDelivery().dispatchDue();
      return { outbound: gate.health(BAILEYS_ACCOUNT_KEY) };
    },
  },
  {
    name: 'whatsapp_get_persona_settings',
    description: 'Get full AI persona, model, system prompt, rules, voice profiles, typing delays, and autonomy policy settings.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => ({
      persona: ctx.moderatorAgent.getPersona(),
      policy: ctx.moderatorAgent.getPolicy(),
    }),
  },
  {
    name: 'whatsapp_update_persona_settings',
    description: 'Update AI persona and autonomy policy settings (name, language, tone, systemPrompt, rules, model, temperature, minConfidence, calibratedGateIntents: up to 50 intent names whose autopilot threshold may be raised to the shadow calibrator candidate (raise-only, at least 50 labelled outcomes per intent), calibratedGateTargetErrorRate: 0.01-0.2 owner edit/reject target (default 0.05), simulateTypingDelay, minTypingDelayMs, maxTypingDelayMs, replyDelayMinSeconds/replyDelayMaxSeconds: 0-600s owner range for the randomized wait before replying (0/0 disables; distinct from typing simulation), readReceipts: boolean, readReceiptsTiming: on_arrival|at_reply (default on_arrival), replyDelayShaping: optional {enabled, lengthScaling?, nightStartHour?, nightEndHour?, nightMinSeconds?, nightMaxSeconds?, timeZone?}, presendSelfReviewEnabled: boolean (default false; fail-open review during replyDelay headroom), presenceAwareTurnTaking: boolean (hold replies while the customer types, bounded), presenceMode: always_online|online_when_replying, voiceName, voiceProfiles, voiceReplyMode: when_asked|mirror (mirror answers a customer voice note with a voice note; default when_asked), voiceSummaryMaxChars: optional 100-2000 chars (longer voice replies send spoken summary + full text), disclosure {mode: off|first_message|always_signature, text, identityQuestion: answer_honestly|handoff_to_human}, reactions: on|off, acknowledgements: off|reaction_preferred|short_text_preferred, constitution: at most 7 short always-on lines, callAutoReject: boolean (auto-reject incoming calls), callFallbackText: up to 500 chars sent once after a call ends unanswered (empty disables), callFallbackCooldownMinutes: 0-1440 minutes between fallback texts per contact, callFallbackMode: text|voice|voice+text (voice sends one voice note in the persona voice, falling back to the text if the audio cannot be made; default text), callFallbackVoiceText: up to 240 chars spoken by that voice note (empty speaks callFallbackText), linkPreviews: boolean (attach SSRF-guarded link previews to outbound text; on unless false), catalogLink: the owner WhatsApp catalog link, exactly https://wa.me/c/<7-15 digits> (empty clears; offered to customers only with WA_CATALOG_LINK on), flywheelEnabled: boolean (live flywheel judge over completed turns, read-only proposals), flywheelSamplingRate: 0-1 fraction of turns judged, flywheelMaxJudgeCallsPerRun: 0-1000, flywheelMaxJudgeCallsPerDay: 0-10000, outboundGateEnabled: boolean (account-level outbound budget gate for the Baileys number), outboundPerMinute/outboundPerHour/outboundPerDay: initiated-send budgets per rolling window, outboundWarmupEnabled/outboundWarmupDays (1-90)/outboundWarmupStartPercent (0-100): new-number warm-up ramp, outboundAllowColdOutreach: boolean (false requires prior inbound or opt-in for initiated sends), outboundAutoPauseEnabled: boolean, outboundOptOutSpikeThreshold, outboundDisconnectThreshold, outboundLowReplyMinSample, outboundLowReplyRatePercent (0-100), whatsappVerificationEnabled: boolean (verify numbers are on WhatsApp before first send/broadcast/import; fail-safe, only proven not-on-WhatsApp blocks), whatsappVerificationPositiveTtlDays: 1-365 days a positive verdict stays fresh, whatsappVerificationNegativeTtlDays: 1-90 days a negative verdict stays fresh, businessHours {enabled: boolean (default false; out-of-hours notice + session greeting lane), timeZone: IANA zone, startHour/endHour: 0-23 local hours [start,end) wrapping past midnight, equal means all day, days: [0-6] local weekdays (0=Sunday), outOfHoursText/greetingText: up to 500 chars (empty uses defaults), greetingEnabled: boolean, greetingButtons: up to 3 {id: slug, title: <=20 chars, intent: general_faq|booking_request|human_handoff}, sessionWindowMinutes: 30-10080}, groupAntiForward {enabled: boolean (default false; flag-only group moderation assist, never deletes/mutes/sends), groups: up to 100 {groupId: @g.us id, mode: flag|sales-guard (sales-guard flags only forwarded-newsletter posts with a sales-signal combination), exemptSenders: up to 100 JIDs/numbers, exemptChannels: up to 100 newsletter JIDs}}, policy.defaultAction, policy.minConfidence, policy.rules).',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        persona: { type: 'object', description: 'Partial ModeratorPersona fields to update' },
        policy: { type: 'object', description: 'Partial PolicyConfig fields to update (defaultAction, minConfidence, rules, version)' },
      },
    },
    handler: async (args, ctx) => {
      const payload: Record<string, unknown> = {};
      if (args.persona !== undefined) payload.persona = optionalRecord(args.persona, 'persona');
      if (args.policy !== undefined) payload.policy = optionalRecord(args.policy, 'policy');
      const updates = decodeAssistantSettings(payload);
      if (!updates) {
        throw new Error('Invalid assistant settings: provide valid persona and/or policy objects');
      }
      if (updates.persona?.consultBeforeReply !== undefined || updates.persona?.knowledgeMode !== undefined ||
          updates.persona?.customerKnowledgeSources !== undefined) {
        throw new Error('Customer knowledge sharing must be set in a verified dashboard owner session');
      }
      const current = ctx.moderatorAgent.getPersona();
      const minDelay = updates.persona?.minTypingDelayMs ?? current.minTypingDelayMs;
      const maxDelay = updates.persona?.maxTypingDelayMs ?? current.maxTypingDelayMs;
      if (minDelay > maxDelay) {
        throw new Error('Minimum response delay exceeds maximum');
      }
      const replyDelayError = replyDelayRangeError(
        updates.persona?.replyDelayMinSeconds ?? current.replyDelayMinSeconds ?? 0,
        updates.persona?.replyDelayMaxSeconds ?? current.replyDelayMaxSeconds ?? 0
      );
      if (replyDelayError) throw new Error(replyDelayError);
      ctx.moderatorAgent.updateSettings(updates);
      return {
        success: true,
        persona: ctx.moderatorAgent.getPersona(),
        policy: ctx.moderatorAgent.getPolicy(),
        // #459: persona text edits land as drafts; publish moves the live text.
        promptDraft: ctx.moderatorAgent.getPromptDraftState(),
      };
    },
  },
  {
    name: 'whatsapp_design_voice_ai',
    description: 'Generate an AI voice design plan (voice prompt, style, and parameters) from a natural-language description.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Natural-language description of desired voice (max 1000 chars)' },
      },
      required: ['description'],
    },
    handler: async (args, ctx) => {
      const planner = requireService(ctx.voiceDesignPlanner, 'AI voice design planner');
      const description = requiredString(args.description, 'description').trim();
      if (!description || description.length > 1000) {
        throw new Error('description must be 1-1000 characters');
      }
      return planner(description);
    },
  },
  {
    name: 'whatsapp_create_designed_voice',
    description: 'Create a stored designed voice via the configured voice synthesizer. Requires a consent attestation that the voice is a synthetic design from a written profile, not a clone of a real person without their consent. Returns the durable designed-voice record to persist with the voice profile.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Voice name (1-120 chars)' },
        description: { type: 'string', description: 'Voice design prompt/description (1-1000 chars)' },
        baseVoice: { type: 'string', description: 'Optional base voice identifier' },
        consentAttested: { type: 'boolean', description: 'Must be true: attests the voice is a synthetic design from a written profile and does not clone a real person without their consent' },
      },
      required: ['name', 'description', 'consentAttested'],
    },
    handler: async (args, ctx) => {
      const synth = requireService(ctx.voiceSynthesizer, 'Voice synthesizer');
      if (!synth.available || !synth.createDesignedVoice) {
        throw new Error(synth.unavailableReason ?? synth.designedVoiceUnavailableReason ?? 'Voice synthesis is unavailable in this runtime');
      }
      const name = requiredString(args.name, 'name').trim();
      const description = requiredString(args.description, 'description').trim();
      const baseVoice = optionalString(args.baseVoice, 'baseVoice')?.trim();
      if (!name || name.length > 120) throw new Error('name must be 1-120 characters');
      if (!description || description.length > 1000) throw new Error('description must be 1-1000 characters');
      if (baseVoice !== undefined && !/^[A-Za-z][A-Za-z0-9_-]{0,159}$/.test(baseVoice)) {
        throw new Error('baseVoice has invalid format');
      }
      if (args.consentAttested !== true) {
        throw new Error('consentAttested must be true: creating a designed voice requires a consent attestation that the voice is a synthetic design from a written profile and does not clone a real person without their consent');
      }
      const designed = await synth.createDesignedVoice(name, description, baseVoice, { attested: true, createdBy: 'mcp' });
      return { success: true, voiceId: designed.providerVoiceId, designed };
    },
  },
  {
    name: 'whatsapp_clone_voice',
    description: 'Clone a voice from audio samples via the configured voice synthesizer (Google Voices replication). Requires a clone consent attestation: the samples are the uploader\u2019s own voice, or a donor voice used with that donor\u2019s consent (donorConsentAttested). Both recordings must be the same adult speaker — a reference sample (10-120s) and a consent recording (3-60s) of the speaker reading the provider consent statement — as WAV 16-bit PCM mono 24 kHz, base64-encoded. The provider verifies the consent recording before creating the voice. Samples are discarded unless retainSamples is true, which keeps both recordings in the encrypted sample store (AES-256-GCM, retentionDays 1-365, default 30) so the voice can be re-cloned; retained donor clones additionally require donorRetentionConsentAttested. The returned record carries hash provenance, the retention state, and the voice-clone-consent-v1 statement. Cloned voices share the designed-voice lifecycle (revoke/delete/erasure destroy retained samples).',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Voice name (1-120 chars)' },
        sourceAudioBase64: { type: 'string', description: 'Base64 WAV reference sample (16-bit PCM mono 24 kHz, 10-120s)' },
        consentAudioBase64: { type: 'string', description: 'Base64 WAV consent recording: the same speaker reading the provider consent statement (16-bit PCM mono 24 kHz, 3-60s)' },
        sampleOwnership: { type: 'string', enum: ['own_voice', 'consented_donor'], description: 'Whose voice the samples carry' },
        consentAttested: { type: 'boolean', description: 'Must be true: attests sample ownership and that the consent recording is the same speaker reading the consent statement' },
        donorConsentAttested: { type: 'boolean', description: 'Must be true for consented_donor clones: the donor consented to their voice being cloned' },
        retainSamples: { type: 'boolean', description: 'Retain both samples encrypted for later re-cloning (default: false, samples discarded)' },
        retentionDays: { type: 'number', description: 'Retention window in days, 1-365 (default: 30); only with retainSamples' },
        donorRetentionConsentAttested: { type: 'boolean', description: 'Must be true for retained consented_donor clones: the donor consented to their recordings being retained for re-cloning' },
        donorRoster: {
          type: 'object',
          description: 'Optional, consented_donor only: the team roster member who is the donor. The clone is refused unless their roster consent verifies now, and the voice stops speaking once it no longer verifies. Adds to the donor consent attestation; it does not replace it.',
          properties: { workspaceId: { type: 'string' }, projectId: { type: 'string' }, memberId: { type: 'string' } },
          required: ['workspaceId', 'projectId', 'memberId'],
        },
      },
      required: ['name', 'sourceAudioBase64', 'consentAudioBase64', 'sampleOwnership', 'consentAttested'],
    },
    handler: async (args, ctx) => {
      const synth = requireService(ctx.voiceSynthesizer, 'Voice synthesizer');
      if (!synth.available || !synth.cloneVoiceFromSamples) {
        throw new Error(synth.cloningUnavailableReason ?? synth.unavailableReason ?? 'Voice cloning is unavailable in this runtime');
      }
      const name = requiredString(args.name, 'name').trim();
      if (!name || name.length > 120) throw new Error('name must be 1-120 characters');
      const sourceAudio = decodeCloneSample(args.sourceAudioBase64, 'sourceAudioBase64', CLONE_SOURCE_MAX_BYTES);
      const consentAudio = decodeCloneSample(args.consentAudioBase64, 'consentAudioBase64', CLONE_CONSENT_MAX_BYTES);
      const sampleOwnership = requiredString(args.sampleOwnership, 'sampleOwnership');
      if (sampleOwnership !== 'own_voice' && sampleOwnership !== 'consented_donor') {
        throw new Error('sampleOwnership must be own_voice or consented_donor');
      }
      if (args.consentAttested !== true) {
        throw new Error('consentAttested must be true: cloning a voice requires a consent attestation that the samples are your own voice, or a donor voice used with that donor\u2019s consent, and that the consent recording is the same speaker reading the consent statement');
      }
      if (sampleOwnership === 'consented_donor' && args.donorConsentAttested !== true) {
        throw new Error('donorConsentAttested must be true: cloning a donor\u2019s voice requires attesting the donor consented to their voice being cloned');
      }
      const retainSamples = optionalBoolean(args.retainSamples, 'retainSamples') ?? false;
      if (retainSamples && sampleOwnership === 'consented_donor' && args.donorRetentionConsentAttested !== true) {
        throw new Error('donorRetentionConsentAttested must be true: retaining a donor\u2019s voice samples requires attesting the donor consented to their recordings being retained for re-cloning');
      }
      const retentionDays = typeof args.retentionDays === 'number' ? args.retentionDays : undefined;
      if (args.retentionDays !== undefined && retentionDays === undefined) throw new Error('retentionDays must be a number of days (1-365)');
      if (args.donorRoster !== undefined && !isVoiceDonorRosterLink(args.donorRoster)) {
        throw new Error('donorRoster must carry workspaceId, projectId and memberId ids');
      }
      const donorRosterLink = isVoiceDonorRosterLink(args.donorRoster) ? args.donorRoster : undefined;
      const outcome = await cloneVoiceLifecycle(
        { tts: synth, sampleStore: ctx.voiceSampleStore, ownerId: ctx.moderatorAgent.getSettingsScope(), donorVerifier: ctx.voiceDonorVerifier?.current },
        name,
        { sourceAudio, consentAudio },
        {
          attested: true, createdBy: 'mcp', sampleOwnership,
          ...(sampleOwnership === 'consented_donor' ? { donorConsentAttested: true as const } : {}),
          ...(retainSamples ? { retainSamples: true as const } : {}),
          ...(retentionDays !== undefined ? { retentionDays } : {}),
          ...(retainSamples && sampleOwnership === 'consented_donor' ? { donorRetentionConsentAttested: true as const } : {}),
          ...(donorRosterLink ? { donorRosterLink } : {}),
        },
      );
      return {
        success: true, voiceId: outcome.designed.providerVoiceId, designed: outcome.designed,
        retention: outcome.retention,
        ...(outcome.retentionExpiresAt ? { retentionExpiresAt: outcome.retentionExpiresAt } : {}),
        ...(outcome.retentionError ? { retentionError: outcome.retentionError } : {}),
      };
    },
  },
  {
    name: 'whatsapp_reclone_voice',
    description: 'Re-clone a stored cloned voice from its retained encrypted samples (provider re-creation after a provider-side deletion, or a refresh with a new consent recording via consentAudioBase64). Consent is re-checked from the durable record: voices cloned without retention, revoked voices, and deleted voices refuse. The retention expiry is preserved. The replaced provider voice is deleted after the new one exists and its outcome is reported.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        voiceId: { type: 'string', description: 'Cloned voice id (voice_…)' },
        name: { type: 'string', description: 'Optional new provider display name (1-120 chars; defaults to the profile name)' },
        consentAudioBase64: { type: 'string', description: 'Optional fresh consent recording (base64 WAV, 3-60s) replacing the retained one' },
      },
      required: ['voiceId'],
    },
    handler: async (args, ctx) => {
      const voiceId = requiredString(args.voiceId, 'voiceId').trim();
      if (!isDesignedVoiceId(voiceId)) throw new Error('voiceId must be a designed voice id (voice_…)');
      const name = optionalString(args.name, 'name')?.trim();
      if (name !== undefined && (!name || name.length > 120)) throw new Error('name must be 1-120 characters');
      const consentAudio = args.consentAudioBase64 !== undefined
        ? decodeCloneSample(args.consentAudioBase64, 'consentAudioBase64', CLONE_CONSENT_MAX_BYTES)
        : undefined;
      const outcome = await recloneDesignedVoiceLifecycle(
        { agent: ctx.moderatorAgent, tts: ctx.voiceSynthesizer, sampleStore: ctx.voiceSampleStore, donorVerifier: ctx.voiceDonorVerifier?.current },
        voiceId,
        { by: 'mcp', ...(name ? { name } : {}), ...(consentAudio ? { consentAudio } : {}) },
      );
      return { success: true, ...outcome };
    },
  },
  {
    name: 'whatsapp_erase_voice_samples',
    description: 'Destroy the retained encrypted samples of a cloned voice without touching the voice itself: the provider voice keeps speaking, re-cloning stops being possible, and the record drops its retention claim. Revoking consent or deleting the voice destroys retained samples too.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        voiceId: { type: 'string', description: 'Cloned voice id (voice_…)' },
      },
      required: ['voiceId'],
    },
    handler: async (args, ctx) => {
      const voiceId = requiredString(args.voiceId, 'voiceId').trim();
      if (!isDesignedVoiceId(voiceId)) throw new Error('voiceId must be a designed voice id (voice_…)');
      const outcome = eraseRetainedSamplesLifecycle({ agent: ctx.moderatorAgent, sampleStore: ctx.voiceSampleStore }, voiceId);
      return { success: true, ...outcome };
    },
  },
  {
    name: 'whatsapp_list_designed_voices',
    description: 'List stored designed and cloned voices with origin (designed|cloned), clone sample provenance (hashes; retained samples stay encrypted and are never returned), sample retention state and expiry, lifecycle state (active, consent_revoked, deleted, provider_delete_failed), provider deletion outcome, and usage audit (synthesis count, last used).',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => ({ voices: listDesignedVoices({ agent: ctx.moderatorAgent }) }),
  },
  {
    name: 'whatsapp_revoke_designed_voice_consent',
    description: 'Revoke the consent attestation of a stored designed voice. The voice becomes immediately unspeakable (fail-closed) and its profile is disabled; retained voice samples are destroyed with the revocation; the provider-side voice still exists until deleted.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        voiceId: { type: 'string', description: 'Designed voice id (voice_…)' },
      },
      required: ['voiceId'],
    },
    handler: async (args, ctx) => {
      const voiceId = requiredString(args.voiceId, 'voiceId').trim();
      if (!isDesignedVoiceId(voiceId)) throw new Error('voiceId must be a designed voice id (voice_…)');
      const outcome = revokeDesignedVoiceLifecycle({ agent: ctx.moderatorAgent, sampleStore: ctx.voiceSampleStore }, voiceId, 'mcp');
      return { success: true, voiceId: outcome.voiceId, state: outcome.state, sampleErasure: outcome.sampleErasure, profile: outcome.profile };
    },
  },
  {
    name: 'whatsapp_delete_designed_voice',
    description: 'Delete a stored designed voice: provider-side where the provider has a deletion contract (Google), with an honest local tombstone either way — the voice stops speaking immediately and retained voice samples are destroyed. With erase=true the local profile is removed entirely once provider deletion is confirmed; until then erasure stays visibly pending and retryable (local samples are still destroyed immediately).',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        voiceId: { type: 'string', description: 'Designed voice id (voice_…)' },
        erase: { type: 'boolean', description: 'Erase all local designed-voice data once provider deletion is confirmed (default: false, keep the audit tombstone)' },
      },
      required: ['voiceId'],
    },
    handler: async (args, ctx) => {
      const voiceId = requiredString(args.voiceId, 'voiceId').trim();
      if (!isDesignedVoiceId(voiceId)) throw new Error('voiceId must be a designed voice id (voice_…)');
      const erase = optionalBoolean(args.erase, 'erase') ?? false;
      const outcome = await deleteDesignedVoiceLifecycle(
        { agent: ctx.moderatorAgent, tts: ctx.voiceSynthesizer, sampleStore: ctx.voiceSampleStore },
        voiceId,
        { by: 'mcp', erase },
      );
      return { success: true, ...outcome };
    },
  },
  {
    name: 'whatsapp_rename_designed_voice',
    description: 'Rename a stored designed voice profile. The provider Voices API has no update method, so the provider-side display name is immutable; the rename applies to the workspace voice profile and says so.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        voiceId: { type: 'string', description: 'Designed voice id (voice_…)' },
        name: { type: 'string', description: 'New profile name (1-120 chars)' },
      },
      required: ['voiceId', 'name'],
    },
    handler: async (args, ctx) => {
      const voiceId = requiredString(args.voiceId, 'voiceId').trim();
      if (!isDesignedVoiceId(voiceId)) throw new Error('voiceId must be a designed voice id (voice_…)');
      const name = requiredString(args.name, 'name').trim();
      if (!name || name.length > 120) throw new Error('name must be 1-120 characters');
      const outcome = renameDesignedVoiceLifecycle({ agent: ctx.moderatorAgent }, voiceId, name);
      return { success: true, ...outcome };
    },
  },
  {
    name: 'whatsapp_connect_whatsapp',
    description: 'Initiate WhatsApp pairing or reconnection (QR code or phone pairing code).',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        pairingPhoneNumber: { type: 'string', description: 'Optional phone number in international digits for pairing code' },
        refresh: { type: 'boolean', description: 'Force fresh QR/pairing session' },
      },
    },
    handler: async (args, ctx) => {
      if (ctx.transportMode === 'meta-cloud') {
        throw new Error('Baileys pairing is disabled in Meta Cloud transport mode');
      }
      if (typeof ctx.whatsappClient.start !== 'function') {
        throw new Error('WhatsApp pairing control is not available in this runtime');
      }
      const phone = optionalString(args.pairingPhoneNumber, 'pairingPhoneNumber')?.trim();
      const refresh = optionalBoolean(args.refresh, 'refresh') ?? false;
      // #218: a registered account pairs under its own lease; a second pair for it is refused.
      const lease = takePairingLease(ctx.accountRegistry, ctx.accountId);
      if (!lease.ok) throw new Error(lease.error);
      // start() records a setup failure as state 'failed' and resolves; free the lease then.
      const start = ctx.whatsappClient.start.bind(ctx.whatsappClient);
      void (async () => {
        try {
          await start(phone, { refresh });
          if (ctx.whatsappClient.getState().state === 'failed') releasePairingLease(ctx.accountRegistry, ctx.accountId);
        } catch {
          releasePairingLease(ctx.accountRegistry, ctx.accountId);
        }
      })();
      return { status: 'initiated', phone, refresh };
    },
  },
  {
    // #201: the pairing material itself. Not a read tool: read-only surfaces never see it, and an
    // attached client reaches it only with the separate pairing grant.
    name: 'whatsapp_get_pairing',
    description: 'Read the current pairing state: the 8-digit pairing code, or the QR text to render, while pairing is waiting.',
    readOnly: false,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      if (ctx.transportMode === 'meta-cloud') {
        throw new Error('Baileys pairing is disabled in Meta Cloud transport mode');
      }
      const state = ctx.whatsappClient.getState();
      const qrText = state.state === 'qr_ready' ? ctx.whatsappClient.getPairingQrText?.() : undefined;
      return {
        state: state.state,
        ...(state.state === 'pairing_code_ready' && state.pairingCode ? { pairingCode: state.pairingCode } : {}),
        ...(qrText ? { qrText } : {}),
      };
    },
  },
  {
    name: 'whatsapp_disconnect_whatsapp',
    description: 'Disconnect the active WhatsApp session and optionally clear saved auth credentials.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        clearSession: { type: 'boolean', description: 'Whether to clear saved session credentials (default: false)' },
      },
    },
    handler: async (args, ctx) => {
      if (ctx.transportMode === 'meta-cloud') {
        throw new Error('Baileys disconnect is disabled in Meta Cloud transport mode');
      }
      if (typeof ctx.whatsappClient.disconnect !== 'function') {
        throw new Error('WhatsApp disconnect control is not available in this runtime');
      }
      const clearSession = optionalBoolean(args.clearSession, 'clearSession') ?? false;
      await ctx.whatsappClient.disconnect(clearSession);
      releasePairingLease(ctx.accountRegistry, ctx.accountId);
      return { status: 'disconnected', clearSession };
    },
  },
  {
    name: 'whatsapp_get_runtime_capabilities',
    description: 'Inspect runtime profile, transport mode, enabled capability matrix, and persisted delivery diagnostics.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => ({
      profile: ctx.runtimeProfile ?? 'FULL',
      transportMode: ctx.transportMode ?? 'baileys',
      capabilities: ctx.capabilityMatrix ?? [],
      persistedDelivery: ctx.memoryStore.getSendLedger().getDiagnosticsSummary(),
      // #451: durable transport liveness (mute episode inputs, recycle cap
      // usage, alert state) beside the delivery diagnostics it explains.
      transportHealth: (() => {
        const store = ctx.memoryStore.getTransportHealthStore();
        const snapshot = store.snapshot();
        return {
          ...snapshot,
          recycleAttemptsInWindow: store.recycleAttempts(Date.now() - RECYCLE_WINDOW_MS).length,
        };
      })(),
      processDiagnostics: ctx.diagnostics?.snapshot() ?? null,
    }),
  },
  {
    name: 'whatsapp_simulate_reply',
    description: 'Simulate how the AI moderator would respond to a test message in dry-run mode without sending or saving to live chats.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Test inbound message text (1-4000 chars)' },
        senderName: { type: 'string', description: 'Optional simulated sender name (max 120 chars)' },
      },
      required: ['text'],
    },
    handler: async (args, ctx) => {
      const text = requiredString(args.text, 'text').trim();
      const senderName = optionalString(args.senderName, 'senderName')?.trim() || 'عميل تجريبي';
      if (!text || text.length > 4000) throw new Error('text must be 1-4000 characters');
      if (senderName.length > 120) throw new Error('senderName must be at most 120 characters');
      const simulatedMsg: ChatMessage = {
        id: crypto.randomUUID(),
        chatId: `sim_${crypto.randomUUID()}@simulator.invalid`,
        sender: 'simulator_user',
        senderName,
        text,
        timestamp: Date.now(),
        isFromMe: false,
        type: 'text',
      };
      const result = await ctx.moderatorAgent.processInboundMessage(simulatedMsg, { dryRun: true });
      return {
        success: true,
        simulatedMessage: simulatedMsg,
        decision: result.decision,
        draftCreated: result.draftCreated,
        shouldSendImmediately: result.shouldSendImmediately,
      };
    },
  },
];
