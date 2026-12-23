import { createLlmProvider, resolveGeminiProviderConfig, resolveLlmProviderConfig } from './ai/provider-config';
import { createHostDraftProvider, probeVertexDraftToken } from './ai/providers/vertex-draft-host';
import { resolveTtsSelection } from './ai/providers/speech';
import { resolveVoiceSampleStoreKey } from './ai/voice-sample-store';
import type { DoctorCheck, DoctorProbes } from './doctor';
import { printable } from './doctor-text';

/**
 * #258: the live model checks for doctor: the active LLM provider, its credentials, the speech
 * capability slots, and the Gemini credential route. Split out of runDoctor for #270.
 */
export async function addModelChecks(probes: DoctorProbes, add: (check: DoctorCheck) => void): Promise<void> {
  // #258: name the active LLM provider; an unknown LLM_PROVIDER fails with
  // the runtime resolver's teaching error instead of passing silently.
  let llmProviderConfig: ReturnType<typeof resolveLlmProviderConfig> | undefined;
  try {
    llmProviderConfig = resolveLlmProviderConfig(probes.env);
    add({ id: 'llm-provider', section: 'live', level: 'pass', label: `LLM provider: ${llmProviderConfig.providerId}` });
  } catch (err) {
    add({ id: 'llm-provider', section: 'live', level: 'fail', label: 'LLM provider configuration is invalid', detail: printable(err instanceof Error ? err.message : String(err)) });
  }
  // #258: an OpenAI-compatible selection authenticates against its own
  // endpoint configuration, never against Gemini credentials.
  const openaiCompatible = llmProviderConfig?.providerId === 'openai-compatible' ? llmProviderConfig.openaiCompatible : undefined;
  if (openaiCompatible) {
    const host = new URL(openaiCompatible.endpoint).host;
    add({
      id: 'model-auth',
      section: 'live',
      level: 'pass',
      label: `OpenAI-compatible endpoint configured: ${host} (model ${openaiCompatible.model})`,
      detail: openaiCompatible.apiKey
        ? 'OPENAI_COMPATIBLE_API_KEY is set (presence only; the key is verified by the first model call).'
        : 'Keyless loopback endpoint (local server).',
    });
  }
  // #258 slice 3: a Claude selection authenticates against its own
  // Anthropic configuration, never against Gemini credentials.
  const claude = llmProviderConfig?.providerId === 'claude' ? llmProviderConfig.claude : undefined;
  if (claude) {
    const host = new URL(claude.endpoint).host;
    add({
      id: 'model-auth',
      section: 'live',
      level: 'pass',
      label: `Claude endpoint configured: ${host} (model ${claude.model})`,
      detail: claude.apiKey
        ? 'ANTHROPIC_API_KEY is set (presence only; the key is verified by the first model call).'
        : 'Keyless loopback endpoint (local proxy).',
    });
  }
  // #258 slice 3: speech capability slots follow the provider selection —
  // transcription needs an audio-capable provider, TTS needs the Google
  // credential route. Unavailable slots warn; they never pass silently.
  if (llmProviderConfig) {
    const transcriptionAvailable = llmProviderConfig.providerId === 'gemini';
    add(transcriptionAvailable
      ? { id: 'speech-transcription', section: 'live', level: 'pass', label: 'Voice-note transcription available (Gemini audio input)' }
      : { id: 'speech-transcription', section: 'live', level: 'warn', label: `Voice-note transcription unavailable with LLM provider '${llmProviderConfig.providerId}'`, detail: 'Voice notes keep their honest placeholder label; select an audio-capable provider to transcribe them.' });
    // #258 slice 7: the TTS selection is its own axis — an explicit
    // OpenAI-compatible speech endpoint passes on its own configuration
    // (host + model, key presence only) and an invalid explicit
    // selection fails with the resolver's teaching error.
    try {
      const ttsSelection = resolveTtsSelection(probes.env);
      if (ttsSelection.provider === 'openai-compatible') {
        const host = new URL(ttsSelection.config.endpoint).host;
        add({
          id: 'speech-tts',
          section: 'live',
          level: 'pass',
          label: `Voice synthesis available (OpenAI-compatible TTS: ${host}, model ${ttsSelection.config.model}, streaming synthesis ${ttsSelection.config.streaming ? 'on' : 'off'})`,
          detail: ttsSelection.config.apiKey
            ? 'Speech endpoint API key is set (presence only; the key is verified by the first synthesis call). Stored designed voices and sample cloning are refused typed on this provider (no stored-voice or cloning contract); they remain Google-only capabilities.'
            : 'Keyless loopback speech endpoint (local server). Stored designed voices and sample cloning are refused typed on this provider (no stored-voice or cloning contract); they remain Google-only capabilities.',
        });
      } else {
        const geminiRoute = probes.env.GEMINI_PROVIDER?.trim().toLowerCase();
        const ttsKeyless = geminiRoute === 'api_key' && !probes.env.GEMINI_API_KEY?.trim();
        add(ttsKeyless
          ? { id: 'speech-tts', section: 'live', level: 'warn', label: 'Voice synthesis unavailable: GEMINI_PROVIDER=api_key without GEMINI_API_KEY', detail: 'Voice replies are disabled until Google TTS credentials are configured (or select TTS_PROVIDER=openai-compatible); the LLM provider selection does not provide text-to-speech.' }
          : { id: 'speech-tts', section: 'live', level: 'pass', label: `Voice synthesis available (Google TTS credential route configured, streaming synthesis ${ttsSelection.streaming ? 'on' : 'off'}, stored designed voices supported with consent attestation and provider-side deletion lifecycle, voice cloning from samples supported behind the clone consent gate with provider-verified consent audio)` });
      }
    } catch (err) {
      add({ id: 'speech-tts', section: 'live', level: 'fail', label: 'TTS provider configuration is invalid', detail: printable(err instanceof Error ? err.message : String(err)) });
    }
    // #258 slice 14: encrypted voice-sample retention needs its own
    // key. A configured key passes (presence only); a malformed key
    // warns because retention will refuse; no key passes with the
    // honest state that cloning works without retention.
    const sampleKeyRaw = probes.env.WA_VOICE_SAMPLE_KEY?.trim();
    const sampleKeyValid = resolveVoiceSampleStoreKey(probes.env) !== undefined;
    add(sampleKeyValid
      ? { id: 'voice-sample-store', section: 'live', level: 'pass', label: 'Encrypted voice-sample retention available (AES-256-GCM store key configured)', detail: 'Retained cloning samples are encrypted at rest under a bounded expiry and can re-create their voice; revoking consent, deleting the voice, or erasing samples destroys them.' }
      : sampleKeyRaw
        ? { id: 'voice-sample-store', section: 'live', level: 'warn', label: 'WA_VOICE_SAMPLE_KEY is set but is not a base64 or hex 32-byte key', detail: 'Voice-sample retention refuses until the key is fixed; cloning without retention still works.' }
        : { id: 'voice-sample-store', section: 'live', level: 'pass', label: 'Voice-sample retention unavailable (no WA_VOICE_SAMPLE_KEY)', detail: 'Cloning works without retention: samples are discarded after creation. Set WA_VOICE_SAMPLE_KEY to a base64 or hex 32-byte key to enable encrypted retention and re-cloning.' });
    // #258 slice 4: the draft slot is derived from the selected provider's
    // draftGeneration capability; an unavailable slot warns with its reason.
    // Slice 6: an explicitly configured Vertex REST mount is reported with
    // its mount health, and its token exchange is probed live when a probe
    // transport is supplied — a failed exchange warns with the typed code,
    // never with upstream prose or credential material.
    let draftCheck: { available: boolean; label: string; detail?: string };
    try {
      const draftSlot = createHostDraftProvider({ provider: createLlmProvider(probes.env), env: probes.env, fetch: probes.vertexDraftFetch });
      if (!draftSlot.available) {
        draftCheck = { available: false, label: 'Objective drafting unavailable', detail: draftSlot.unavailableReason };
      } else if (draftSlot.mount?.implementation === 'vertex-rest') {
        const mount = draftSlot.mount;
        const base = `Objective drafting available via Vertex REST (project ${mount.projectId ?? 'pinned'}, ${mount.location ?? 'global'}, model ${draftSlot.modelId ?? 'pinned'}, token source ${mount.tokenSource ?? 'host'})`;
        if (probes.vertexDraftFetch) {
          const probe = await probeVertexDraftToken(probes.env, { fetch: probes.vertexDraftFetch });
          draftCheck = probe.status === 'verified'
            ? { available: true, label: `${base}; token exchange verified` }
            : { available: false, label: 'Objective drafting unavailable: Vertex token exchange failed', detail: `${base}; exchange refused (${printable(probe.status === 'refused' ? probe.code : probe.status)}) — check the service-account credential or metadata route, then re-run doctor.` };
        } else {
          draftCheck = { available: true, label: base, detail: 'Vertex mount configuration is valid; token exchange was not probed live.' };
        }
      } else {
        draftCheck = { available: true, label: `Objective drafting available (${draftSlot.id}, model ${draftSlot.modelId ?? 'pinned'})` };
      }
    } catch (err) {
      draftCheck = { available: false, label: 'Objective drafting unavailable', detail: printable(err instanceof Error ? err.message : String(err)) };
    }
    add(draftCheck.available
      ? { id: 'draft-generation', section: 'live', level: 'pass', label: draftCheck.label }
      : { id: 'draft-generation', section: 'live', level: 'warn', label: draftCheck.label, detail: draftCheck.detail });
    // #258 slice 12: roster partitions are reported per owner. Doctor
    // reads storage only, so it reports enrolled members per owner and
    // never claims live consent (verified at draft time).
    if (probes.consentedRosterOwners) {
      try {
        const owners = probes.consentedRosterOwners();
        if (owners === undefined) {
          add({ id: 'consented-roster', section: 'live', level: 'warn', label: 'Consented-roster partitions unavailable', detail: 'The Team Coordinator host store could not be read; draft assignees stay unresolved until it is available.' });
        } else if (owners.length === 0) {
          add({ id: 'consented-roster', section: 'live', level: 'warn', label: 'No consented-roster owner partitions', detail: 'No project owner authority exists yet; provision the Team Coordinator host to enable consented draft assignees.' });
        } else {
          const perOwner = owners.map(owner => `${owner.ownerId.slice(0, 8)}…: ${owner.projects} project(s), ${owner.enrolledMembers} enrolled member(s), ${owner.auditRows} consent-check audit row(s)`).join('; ');
          add({ id: 'consented-roster', section: 'live', level: 'pass', label: `Consented rosters partitioned across ${owners.length} owner(s)`, detail: `${perOwner}. Live consent is verified at draft time inside each owner's partition.` });
        }
      } catch (err) {
        add({ id: 'consented-roster', section: 'live', level: 'warn', label: 'Consented-roster partitions unavailable', detail: printable(err instanceof Error ? err.message : String(err)) });
      }
    }
  }
  if (!openaiCompatible && !claude) {
  // WA-AUDIT-01: an explicit GEMINI_PROVIDER is validated with the runtime's own resolver.
  let providerError = '';
  if (probes.env.GEMINI_PROVIDER?.trim()) {
    try { resolveGeminiProviderConfig(probes.env); } catch (err) {
      providerError = printable(err instanceof Error ? err.message : String(err));
    }
  }
  const provider = probes.env.GEMINI_PROVIDER?.trim().toLowerCase();
  const hasKey = provider !== 'vertex' && Boolean(probes.env.GEMINI_API_KEY);
  let gcloudOk = false;
  let gcloudError = '';
  if (!providerError && (provider === 'auto' || !hasKey)) {
    try { gcloudOk = await probes.gcloudAuthenticated(); } catch (err) {
      gcloudError = printable(err instanceof Error ? err.message : String(err));
    }
  }
  if (providerError) {
    add({ id: 'model-auth', section: 'live', level: 'fail', label: 'Model provider configuration is invalid', detail: providerError });
  } else if (gcloudOk) {
    add({ id: 'model-auth', section: 'live', level: 'pass', label: 'gcloud account and project available' });
  } else if (hasKey && probes.verifyModelKey) {
    // WA-011: key presence is not validity; verify against the model API.
    let keyValid = false;
    let keyError = '';
    try {
      keyValid = await probes.verifyModelKey();
    } catch (err) {
      keyError = printable(err instanceof Error ? err.message : String(err));
    }
    add(keyValid
      ? { id: 'model-auth', section: 'live', level: 'pass', label: 'Gemini API key verified with the model API' }
      : { id: 'model-auth', section: 'live', level: 'fail', label: 'GEMINI_API_KEY was rejected by the model API', detail: `The configured key did not authenticate.${keyError ? ` Verification error: ${keyError}` : ''}` });
  } else {
    add(hasKey
      ? { id: 'model-auth', section: 'live', level: 'pass', label: 'Gemini API key configured' }
      : { id: 'model-auth', section: 'live', level: 'fail', label: 'No model credentials', detail: `Set GEMINI_API_KEY, or run \`gcloud auth login\` and \`gcloud config set project <id>\` (the app uses the active gcloud account and project).${gcloudError ? ` gcloud said: ${gcloudError}` : ''}` });
  }
  }
}
