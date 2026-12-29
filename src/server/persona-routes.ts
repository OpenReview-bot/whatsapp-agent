/**
 * Persona and voice routes, moved out of api.ts (#270) with no behavior change: the persona settings,
 * voice previews, designed voices (create, list, revoke, rename, delete, re-clone, AI design) and
 * consent-gated voice cloning. One voice operation runs at a time.
 */
import type { Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyTextWithCap } from '../agent/media-bounds';
import { TtsUnavailableError } from '../ai/providers/speech';
import { VoiceCreationError } from '../ai/voice-synthesizer';
import { cloneVoiceLifecycle, deleteDesignedVoiceLifecycle, eraseRetainedSamplesLifecycle, listDesignedVoices, recloneDesignedVoiceLifecycle, renameDesignedVoiceLifecycle, revokeDesignedVoiceLifecycle } from '../ai/designed-voice-lifecycle';
import { decodeAssistantSettings, isVoiceProfile, replyDelayRangeError } from '../domain/assistant-settings';
import { DesignedVoiceError, isDesignedVoiceId, isVoiceDonorRosterLink, syntheticAudioDisclosure, syntheticAudioDisclosureComment, CLONE_CONSENT_MAX_BYTES, CLONE_SOURCE_MAX_BYTES } from '../domain/designed-voices';
import { emitAuditSafely, type AuditRecorder } from '../observability/settings-audit';
import type { ApiDependencies } from './api';
import type { DashboardAuth } from './dashboard-auth';

export type PersonaRouteDeps = Pick<ApiDependencies, 'moderatorAgent' | 'voiceDesignPlanner' | 'voiceDonorVerifier' | 'voiceSampleStore' | 'voiceSynthesizer'> & {
  settingsAudit?: AuditRecorder;
};

/** HTTP status for the clone and re-clone refusals that are not plain bad requests. */
function designedVoiceErrorStatus(code: DesignedVoiceError['code'], fallback: 400): 400 | 409 | 413 | 422 | 503 {
  switch (code) {
    case 'sample_too_large': return 413;
    case 'sample_store_unavailable':
    case 'donor_roster_unavailable': return 503;
    case 'donor_not_consented': return 422;
    case 'donor_consent_lapsed': return 409;
    default: return fallback;
  }
}

/** #258 slice 13: strict base64 decode for cloning samples; WAV validation runs later. */
function decodeCloneSampleBase64(value: unknown): Buffer | undefined {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
  return Buffer.from(value, 'base64');
}

export function registerPersonaRoutes(app: Hono, deps: PersonaRouteDeps, isVerifiedDashboardOwner: DashboardAuth): void {
  // Persona & Configuration
  app.get('/api/persona', (c) => {
    return c.json({
      persona: deps.moderatorAgent.getPersona(),
      policy: deps.moderatorAgent.getPolicy(),
      personaConfigured: deps.moderatorAgent.isPersonaConfigured()
    });
  });

  let voicePreviewPending = false;
  app.post('/api/persona/voice-preview', async (c) => {
    if (!deps.voiceSynthesizer?.available) return c.json({error:deps.voiceSynthesizer?.unavailableReason ?? 'Voice synthesis unavailable'},503);
    let body: unknown;
    try { body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, 8192)); }
    catch (err) { return c.json({error:'Invalid preview request'},err instanceof MediaTooLargeError ? 413 : 400); }
    if (!body || typeof body !== 'object' || !('text' in body) || !('profile' in body) ||
      typeof body.text !== 'string' || !body.text.trim() || body.text.length > 500 ||
      !isVoiceProfile(body.profile)) return c.json({error:'Invalid voice preview'},400);
    if (voicePreviewPending) return c.json({error:'A voice preview is already running'},429);
    voicePreviewPending = true;
    try {
      const audio = await deps.voiceSynthesizer.synthesizeVoice(body.text, body.profile, { signal: c.req.raw.signal });
      // #258 slice 13: stored-voice previews disclose synthetic audio
      // in the response headers (the Ogg container carries the same
      // disclosure as a comment).
      const disclosure = syntheticAudioDisclosure(body.profile);
      return c.body(new Uint8Array(audio),200,{'Content-Type':'audio/ogg','Cache-Control':'no-store',...(disclosure ? {'X-Synthetic-Audio':syntheticAudioDisclosureComment(disclosure)} : {})});
    } catch (error) {
      // #258 slice 9: designed-voice refusals stay typed and visible —
      // an unowned or consent-missing voice is the owner's to fix (403),
      // a provider without stored voices is a configuration fact (503).
      if (error instanceof DesignedVoiceError) {
        return c.json({error:error.message,code:error.code}, error.code === 'provider_unsupported' || error.code === 'provider_mismatch' ? 503 : 403);
      }
      if (error instanceof TtsUnavailableError) return c.json({error:error.message},503);
      return c.json({error:'Could not generate voice preview. Check voice provider access and audio tools.'},502);
    } finally { voicePreviewPending = false; }
  });

  app.post('/api/persona/voice-design', async (c) => {
    if (!deps.voiceSynthesizer?.available || !deps.voiceSynthesizer.createDesignedVoice) return c.json({error:deps.voiceSynthesizer?.unavailableReason ?? deps.voiceSynthesizer?.designedVoiceUnavailableReason ?? 'Voice synthesis unavailable'},503);
    let body: unknown;
    try { body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, 8192)); }
    catch (err) { return c.json({error:'Invalid voice design request'},err instanceof MediaTooLargeError ? 413 : 400); }
    if (!body || typeof body !== 'object' || !('name' in body) || !('description' in body) ||
      typeof body.name !== 'string' || !body.name.trim() || body.name.length > 120 ||
      typeof body.description !== 'string' || !body.description.trim() || body.description.length > 1000) {
      return c.json({error:'Invalid voice design'},400);
    }
    const baseVoice = 'baseVoice' in body ? body.baseVoice : undefined;
    if (baseVoice !== undefined && (typeof baseVoice !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,159}$/.test(baseVoice))) {
      return c.json({error:'Invalid base voice'},400);
    }
    // #258 slice 9: creation requires the owner's consent attestation —
    // the voice is a synthetic design from a written profile, not a
    // clone of a real person made without their consent.
    const consentAttested = 'consentAttested' in body && body.consentAttested === true;
    if (!consentAttested) {
      return c.json({error:'Creating a designed voice requires a consent attestation: confirm the voice is a synthetic design from a written profile and does not clone a real person without their consent.',code:'CONSENT_REQUIRED'},400);
    }
    if (voicePreviewPending) return c.json({error:'A voice operation is already running'},429);
    voicePreviewPending = true;
    try {
      const designed = await deps.voiceSynthesizer.createDesignedVoice(body.name.trim(),body.description.trim(),baseVoice,{attested:true,createdBy:'owner'});
      return c.json({voiceId:designed.providerVoiceId,designed},201);
    } catch (error) {
      if (error instanceof VoiceCreationError && error.status === 429) {
        return c.json({error:'Google Cloud rejected voice creation: project voice-creation quota exhausted or unavailable. Check the Voices API quota before retrying.',code:'VOICE_CREATION_QUOTA'},429);
      }
      return c.json({error:'Voice creation could not be confirmed. Check Google Cloud access and stored voices before retrying.'},502);
    } finally { voicePreviewPending = false; }
  });

  // #258 slice 13: voice cloning from samples, behind the clone
  // consent gate. Owner-session route (same gate as voice design):
  // samples are uploaded by the owner only, validated as bounded WAV
  // PCM16 mono 24 kHz, passed to the provider's replication call
  // (which verifies the consent recording server-side), and then
  // discarded — only hashes persist in the returned record. #258
  // slice 14: with retainSamples (a separate retention consent; donor
  // clones need donor retention consent too) both samples enter the
  // encrypted sample store under a bounded expiry for re-cloning.
  app.post('/api/persona/voice-clone', async (c) => {
    if (!deps.voiceSynthesizer?.available || !deps.voiceSynthesizer.cloneVoiceFromSamples) {
      return c.json({error:deps.voiceSynthesizer?.cloningUnavailableReason ?? deps.voiceSynthesizer?.unavailableReason ?? 'Voice cloning unavailable',code:'clone_unsupported'},503);
    }
    let body: unknown;
    // Base64 of both capped samples plus JSON overhead.
    const maxCloneBody = Math.ceil((CLONE_SOURCE_MAX_BYTES + CLONE_CONSENT_MAX_BYTES) * 4 / 3) + 8192;
    try { body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, maxCloneBody)); }
    catch (err) { return c.json({error:'Invalid voice clone request'},err instanceof MediaTooLargeError ? 413 : 400); }
    if (!body || typeof body !== 'object' || !('name' in body) ||
      typeof body.name !== 'string' || !body.name.trim() || body.name.length > 120) {
      return c.json({error:'Invalid voice clone'},400);
    }
    const sourceAudio = 'sourceAudioBase64' in body ? decodeCloneSampleBase64(body.sourceAudioBase64) : undefined;
    const consentAudio = 'consentAudioBase64' in body ? decodeCloneSampleBase64(body.consentAudioBase64) : undefined;
    if (!sourceAudio || !consentAudio) {
      return c.json({error:'Cloning requires sourceAudioBase64 and consentAudioBase64 WAV samples',code:'sample_invalid'},400);
    }
    const sampleOwnership = 'sampleOwnership' in body ? body.sampleOwnership : undefined;
    const consentAttested = 'consentAttested' in body && body.consentAttested === true;
    const donorConsentAttested = 'donorConsentAttested' in body && body.donorConsentAttested === true;
    if (!consentAttested || (sampleOwnership !== 'own_voice' && sampleOwnership !== 'consented_donor') || (sampleOwnership === 'consented_donor' && !donorConsentAttested)) {
      return c.json({error:'Cloning a voice requires a consent attestation: confirm the samples are your own voice, or a donor voice used with that donor\u2019s consent, and that the consent recording is the same speaker reading the consent statement.',code:'CLONE_CONSENT_REQUIRED'},400);
    }
    const retainSamples = 'retainSamples' in body && body.retainSamples === true;
    const donorRetentionConsentAttested = 'donorRetentionConsentAttested' in body && body.donorRetentionConsentAttested === true;
    if (retainSamples && sampleOwnership === 'consented_donor' && !donorRetentionConsentAttested) {
      return c.json({error:'Retaining a donor\u2019s voice samples requires attesting that the donor consented to their recordings being kept for re-cloning.',code:'RETENTION_CONSENT_REQUIRED'},400);
    }
    const retentionDays = 'retentionDays' in body ? body.retentionDays : undefined;
    if (retentionDays !== undefined && typeof retentionDays !== 'number') {
      return c.json({error:'retentionDays must be a number of days (1-365)',code:'retention_consent_missing'},400);
    }
    // ADR-0003: an optional roster link names the donor; it adds to the donor attestation above.
    const donorRosterLink = 'donorRoster' in body ? body.donorRoster : undefined;
    if (donorRosterLink !== undefined && !isVoiceDonorRosterLink(donorRosterLink)) {
      return c.json({error:'donorRoster must carry workspaceId, projectId and memberId ids',code:'clone_consent_missing'},400);
    }
    if (voicePreviewPending) return c.json({error:'A voice operation is already running'},429);
    voicePreviewPending = true;
    try {
      const outcome = await cloneVoiceLifecycle(
        { tts: deps.voiceSynthesizer, sampleStore: deps.voiceSampleStore, ownerId: deps.moderatorAgent.getSettingsScope(), donorVerifier: deps.voiceDonorVerifier?.current },
        body.name.trim(),
        { sourceAudio, consentAudio },
        {
          attested: true, createdBy: 'owner', sampleOwnership,
          ...(sampleOwnership === 'consented_donor' ? { donorConsentAttested: true as const } : {}),
          ...(retainSamples ? { retainSamples: true as const } : {}),
          ...(retentionDays !== undefined ? { retentionDays } : {}),
          ...(retainSamples && sampleOwnership === 'consented_donor' ? { donorRetentionConsentAttested: true as const } : {}),
          ...(donorRosterLink ? { donorRosterLink } : {}),
        },
      );
      return c.json({
        voiceId: outcome.designed.providerVoiceId, designed: outcome.designed,
        retention: outcome.retention,
        ...(outcome.retentionExpiresAt ? { retentionExpiresAt: outcome.retentionExpiresAt } : {}),
        ...(outcome.retentionError ? { retentionError: outcome.retentionError } : {}),
      },201);
    } catch (error) {
      if (error instanceof DesignedVoiceError) {
        return c.json({error:error.message,code:error.code}, designedVoiceErrorStatus(error.code, 400));
      }
      if (error instanceof VoiceCreationError && error.status === 429) {
        return c.json({error:'Google Cloud rejected voice cloning: project voice-creation quota exhausted or unavailable. Check the Voices API quota before retrying.',code:'VOICE_CREATION_QUOTA'},429);
      }
      if (error instanceof VoiceCreationError) {
        return c.json({error:'Voice cloning was rejected by the provider. Check that both recordings are the same adult speaker and the consent recording reads the consent statement.',code:'VOICE_CLONE_REJECTED'},502);
      }
      return c.json({error:'Voice cloning could not be confirmed. Check Google Cloud access and stored voices before retrying.'},502);
    } finally { voicePreviewPending = false; }
  });

  // #258 slice 10: designed-voice lifecycle — list with state + usage,
  // consent revocation (immediately unspeakable), provider-side
  // deletion/erasure with honest tombstones, and local rename (the
  // Voices API has no update method). Every mutation returns the
  // refreshed persona so Settings never renders stale lifecycle state.
  app.get('/api/persona/voice-design', (c) => {
    return c.json({ voices: listDesignedVoices({ agent: deps.moderatorAgent }) });
  });

  app.post('/api/persona/voice-design/:voiceId/revoke', (c) => {
    const voiceId = c.req.param('voiceId');
    if (!isDesignedVoiceId(voiceId)) return c.json({error:'Invalid designed voice id'},400);
    try {
      const outcome = revokeDesignedVoiceLifecycle({ agent: deps.moderatorAgent, sampleStore: deps.voiceSampleStore }, voiceId, 'owner');
      return c.json({ success: true, ...outcome, persona: deps.moderatorAgent.getPersona() });
    } catch (error) {
      if (error instanceof DesignedVoiceError) return c.json({error:error.message,code:error.code},404);
      return c.json({error:'Could not revoke the designed voice consent'},500);
    }
  });

  app.delete('/api/persona/voice-design/:voiceId', async (c) => {
    const voiceId = c.req.param('voiceId');
    if (!isDesignedVoiceId(voiceId)) return c.json({error:'Invalid designed voice id'},400);
    const erase = c.req.query('erase') === 'true';
    if (voicePreviewPending) return c.json({error:'A voice operation is already running'},429);
    voicePreviewPending = true;
    try {
      const outcome = await deleteDesignedVoiceLifecycle(
        { agent: deps.moderatorAgent, tts: deps.voiceSynthesizer, sampleStore: deps.voiceSampleStore },
        voiceId,
        { by: 'owner', erase },
      );
      // A provider-delete failure is a successful local tombstone with
      // an honest pending state, not an HTTP error.
      return c.json({ success: true, ...outcome, persona: deps.moderatorAgent.getPersona() });
    } catch (error) {
      if (error instanceof DesignedVoiceError) return c.json({error:error.message,code:error.code},404);
      return c.json({error:'Could not delete the designed voice'},500);
    } finally { voicePreviewPending = false; }
  });

  app.patch('/api/persona/voice-design/:voiceId', async (c) => {
    const voiceId = c.req.param('voiceId');
    if (!isDesignedVoiceId(voiceId)) return c.json({error:'Invalid designed voice id'},400);
    let body: unknown;
    try { body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw, 4096)); }
    catch (err) { return c.json({error:'Invalid rename request'},err instanceof MediaTooLargeError ? 413 : 400); }
    if (!body || typeof body !== 'object' || !('name' in body) ||
      typeof body.name !== 'string' || !body.name.trim() || body.name.length > 120) {
      return c.json({error:'Invalid voice name'},400);
    }
    try {
      const outcome = renameDesignedVoiceLifecycle({ agent: deps.moderatorAgent }, voiceId, body.name.trim());
      return c.json({ success: true, ...outcome, persona: deps.moderatorAgent.getPersona() });
    } catch (error) {
      if (error instanceof DesignedVoiceError) return c.json({error:error.message,code:error.code},404);
      return c.json({error:'Could not rename the designed voice'},500);
    }
  });

  // #258 slice 14: re-clone from retained encrypted samples (provider
  // re-creation or consent-recording refresh). Consent is re-checked
  // from the durable record; legacy non-retained voices, revoked
  // voices, and expired samples refuse typed before any provider call.
  app.post('/api/persona/voice-design/:voiceId/reclone', async (c) => {
    const voiceId = c.req.param('voiceId');
    if (!isDesignedVoiceId(voiceId)) return c.json({error:'Invalid designed voice id'},400);
    if (!deps.voiceSynthesizer?.available || !deps.voiceSynthesizer.cloneVoiceFromSamples) {
      return c.json({error:deps.voiceSynthesizer?.cloningUnavailableReason ?? deps.voiceSynthesizer?.unavailableReason ?? 'Voice cloning unavailable',code:'clone_unsupported'},503);
    }
    let body: unknown = {};
    const maxRecloneBody = Math.ceil(CLONE_CONSENT_MAX_BYTES * 4 / 3) + 8192;
    try {
      const text = await readRequestBodyTextWithCap(c.req.raw, maxRecloneBody);
      body = text.trim() ? JSON.parse(text) : {};
    } catch (err) { return c.json({error:'Invalid re-clone request'},err instanceof MediaTooLargeError ? 413 : 400); }
    if (!body || typeof body !== 'object') return c.json({error:'Invalid re-clone request'},400);
    const name = 'name' in body ? body.name : undefined;
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 120)) {
      return c.json({error:'Invalid voice name'},400);
    }
    const consentAudio = 'consentAudioBase64' in body ? decodeCloneSampleBase64(body.consentAudioBase64) : undefined;
    if ('consentAudioBase64' in body && !consentAudio) {
      return c.json({error:'consentAudioBase64 must be a base64 WAV consent recording',code:'sample_invalid'},400);
    }
    if (voicePreviewPending) return c.json({error:'A voice operation is already running'},429);
    voicePreviewPending = true;
    try {
      const outcome = await recloneDesignedVoiceLifecycle(
        { agent: deps.moderatorAgent, tts: deps.voiceSynthesizer, sampleStore: deps.voiceSampleStore, donorVerifier: deps.voiceDonorVerifier?.current },
        voiceId,
        { by: 'owner', ...(name ? { name: name.trim() } : {}), ...(consentAudio ? { consentAudio } : {}) },
      );
      return c.json({ success: true, ...outcome, persona: deps.moderatorAgent.getPersona() });
    } catch (error) {
      if (error instanceof DesignedVoiceError) {
        return c.json({error:error.message,code:error.code}, error.code === 'unowned_voice' ? 404 : error.code === 'clone_unsupported' ? 503 : designedVoiceErrorStatus(error.code, 400));
      }
      if (error instanceof VoiceCreationError && error.status === 429) {
        return c.json({error:'Google Cloud rejected voice re-cloning: project voice-creation quota exhausted or unavailable. Check the Voices API quota before retrying.',code:'VOICE_CREATION_QUOTA'},429);
      }
      return c.json({error:'Voice re-cloning could not be confirmed. Check Google Cloud access and stored voices before retrying.'},502);
    } finally { voicePreviewPending = false; }
  });

  // #258 slice 14: destroy retained samples only — the voice keeps
  // speaking, re-cloning stops being possible.
  app.delete('/api/persona/voice-design/:voiceId/samples', (c) => {
    const voiceId = c.req.param('voiceId');
    if (!isDesignedVoiceId(voiceId)) return c.json({error:'Invalid designed voice id'},400);
    try {
      const outcome = eraseRetainedSamplesLifecycle({ agent: deps.moderatorAgent, sampleStore: deps.voiceSampleStore }, voiceId);
      return c.json({ success: true, ...outcome, persona: deps.moderatorAgent.getPersona() });
    } catch (error) {
      if (error instanceof DesignedVoiceError) return c.json({error:error.message,code:error.code},404);
      return c.json({error:'Could not erase the retained voice samples'},500);
    }
  });

  app.post('/api/persona/voice-design/ai', async (c) => {
    if (!deps.voiceDesignPlanner) return c.json({error:'AI voice design unavailable'},503);
    let body: unknown;
    try { body = JSON.parse(await readRequestBodyTextWithCap(c.req.raw,8192)); }
    catch (err) { return c.json({error:'Invalid voice brief'},err instanceof MediaTooLargeError ? 413 : 400); }
    if (!body || typeof body !== 'object' || !('description' in body) ||
      typeof body.description !== 'string' || !body.description.trim() || body.description.length > 1000) {
      return c.json({error:'Invalid voice brief'},400);
    }
    if (voicePreviewPending) return c.json({error:'A voice operation is already running'},429);
    voicePreviewPending = true;
    try {
      const plan = await deps.voiceDesignPlanner(body.description.trim());
      return c.json(plan);
    } catch {
      return c.json({error:'Could not generate the voice prompt. Check Vertex AI access and try again.'},502);
    } finally { voicePreviewPending = false; }
  });

  app.put('/api/persona', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const updates = decodeAssistantSettings(body);
    if (!updates) return c.json({error:'Invalid assistant settings'},400);
    if (updates.persona?.claimGate !== undefined && !isVerifiedDashboardOwner(c)) {
      return c.json({ error: 'Verified dashboard owner session required to modify claim gate settings' }, 401);
    }
    if ((updates.persona?.businessLocations !== undefined || updates.persona?.shareableContactCards !== undefined) && !isVerifiedDashboardOwner(c)) {
      return c.json({ error: 'Verified dashboard owner session required to change shareable sources' }, 401);
    }
    if ((updates.persona?.consultBeforeReply !== undefined || updates.persona?.knowledgeMode !== undefined ||
         updates.persona?.customerKnowledgeSources !== undefined) && !isVerifiedDashboardOwner(c)) {
      return c.json({ error: 'Verified dashboard owner session required to change customer knowledge sharing' }, 401);
    }
    const current = deps.moderatorAgent.getPersona();
    const currentPolicy = deps.moderatorAgent.getPolicy();
    if ((updates.persona?.minTypingDelayMs ?? current.minTypingDelayMs) > (updates.persona?.maxTypingDelayMs ?? current.maxTypingDelayMs)) return c.json({error:'Minimum response delay exceeds maximum'},400);
    const replyDelayError = replyDelayRangeError(
      updates.persona?.replyDelayMinSeconds ?? current.replyDelayMinSeconds ?? 0,
      updates.persona?.replyDelayMaxSeconds ?? current.replyDelayMaxSeconds ?? 0
    );
    if (replyDelayError) return c.json({error: replyDelayError},400);
    try {
      deps.moderatorAgent.updateSettings(updates);
    } catch (err) {
      return c.json({error: err instanceof Error ? err.message : 'Invalid assistant settings'},400);
    }
    const nextPersona = deps.moderatorAgent.getPersona();
    const nextPolicy = deps.moderatorAgent.getPolicy();
    const scope = typeof deps.moderatorAgent.getSettingsScope === 'function'
      ? deps.moderatorAgent.getSettingsScope()
      : 'default';
    emitAuditSafely(deps.settingsAudit, {
      actor: 'owner',
      resourceType: 'persona',
      resourceId: scope,
      action: 'update',
      before: current,
      after: nextPersona,
      summary: nextPersona.name,
    });
    emitAuditSafely(deps.settingsAudit, {
      actor: 'owner',
      resourceType: 'policy',
      resourceId: scope,
      action: 'update',
      before: currentPolicy,
      after: nextPolicy,
    });
    return c.json({
      success: true,
      persona: nextPersona,
      policy: nextPolicy,
      personaConfigured: deps.moderatorAgent.isPersonaConfigured(),
      // #459: persona text edits land as drafts; the live text changes on publish.
      promptDraft: deps.moderatorAgent.getPromptDraftState()
    });
  });
}
