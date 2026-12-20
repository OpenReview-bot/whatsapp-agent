import type { CloneConsentAttestation, CloneVoiceSamples, DesignedVoiceConsentAttestation } from '../../domain/designed-voices';
import type { DesignedVoiceRecord, VoiceProfile } from '../../domain/types';
import { resolveGeminiProviderConfig } from '../provider-config';
import { isRecord } from '../response-validation';
import { VoiceSynthesizer } from '../voice-synthesizer';
import {
  classifyLlmError,
  type LlmProvider,
} from './llm-provider';
import {
  OpenAiCompatibleTtsProvider,
  resolveOpenAiTtsConfig,
  type OpenAiTtsConfig,
} from './openai-tts';
import {
  resolveTtsStreamingConfig,
  type TtsProgress,
  type TtsSynthesisOptions,
} from '../tts-stream';

export type { TtsProgress, TtsSynthesisOptions };

/**
 * #258 slice 3: the transcription and TTS capability slots.
 *
 * Speech is a separate capability from text generation, exactly like the
 * WebSearch slot: a provider may generate perfectly well and still be
 * unable to hear a WhatsApp voice note or speak one back. Each slot makes
 * that explicit — an implementation when the runtime can actually do the
 * work, an honest unavailable slot otherwise. Unavailable means the call
 * refuses with a typed error naming the reason; nothing ever fabricates a
 * transcript or an audio buffer.
 *
 * Transcription availability derives from the active LLM provider's
 * `audioTranscription` capability (Gemini takes audio inline; the
 * OpenAI-compatible and Claude adapters do not). TTS availability derives
 * from the Google credential route the synthesizer runs on, independent of
 * the LLM provider: selecting Claude for text never silently grants or
 * revokes voice replies.
 */

export interface TranscriptionResult {
  transcription: string;
  summary?: string;
  languageDetected?: string;
}

export interface TranscriptionProvider {
  readonly id: string;
  readonly available: boolean;
  readonly unavailableReason?: string;
  transcribe(audio: Buffer | Uint8Array, mimeType?: string): Promise<TranscriptionResult>;
}

export class TranscriptionUnavailableError extends Error {
  readonly provider: string;
  constructor(provider: string, reason: string) {
    super(`Audio transcription is unavailable: ${reason}`);
    this.name = 'TranscriptionUnavailableError';
    this.provider = provider;
  }
}

export function createUnavailableTranscription(reason: string): TranscriptionProvider {
  return {
    id: 'unavailable',
    available: false,
    unavailableReason: reason,
    async transcribe(): Promise<TranscriptionResult> {
      throw new TranscriptionUnavailableError('unavailable', reason);
    },
  };
}

const TRANSCRIPTION_PROMPT = `أنت مساعد خبير وموديرتور ذكي. مهمتك هي تفريغ هذا المقطع الصوتي الوارد من تطبيق واتساب بدقة شديدة باللغة العربية (سواء كانت لهجة عامية مصرية أو خليجية أو فصحى أو إنجليزية).
قم بإرجاع النتيجة بتنسيق JSON التالي فقط بدون أي علامات ماركداون إضافية:
{
  "transcription": "النص الحرفي الدقيق لما قيل في الرسالة الصوتية",
  "summary": "ملخص سريع للنقطة الأساسية في جملة واحدة",
  "language": "اللهجة أو اللغة المكتشفة"
}`;

/** Builds the transcription slot for the active LLM provider. */
export function createTranscriptionProvider(provider: LlmProvider): TranscriptionProvider {
  if (!provider.capabilities.audioTranscription) {
    return createUnavailableTranscription(
      `LLM provider '${provider.id}' cannot accept audio input; voice-note transcription needs an audio-capable provider`,
    );
  }
  return {
    id: `${provider.id}-transcription`,
    available: true,
    async transcribe(audio: Buffer | Uint8Array, mimeType = 'audio/ogg; codecs=opus'): Promise<TranscriptionResult> {
      const base64Audio = Buffer.isBuffer(audio)
        ? audio.toString('base64')
        : Buffer.from(audio).toString('base64');
      const transcribeWith = (model: string) => provider.generate([
        {
          role: 'user',
          parts: [
            { type: 'media', mimeType, data: base64Audio },
            { type: 'text', text: TRANSCRIPTION_PROMPT },
          ],
        },
      ], {
        model,
        responseMimeType: 'application/json',
      });
      let response;
      try {
        response = await transcribeWith(provider.models.purposes.transcription);
      } catch (err) {
        // Auth failures and caller aborts never switch models (house rule);
        // only a transient/model failure earns the fallback model.
        const errorClass = classifyLlmError(err);
        if (errorClass === 'auth' || errorClass === 'aborted') throw err;
        response = await transcribeWith(provider.models.purposes.transcriptionFallback);
      }
      try {
        const parsed: unknown = JSON.parse(response.text);
        if (isRecord(parsed)) {
          const record = parsed;
          return {
            transcription: typeof record.transcription === 'string' && record.transcription ? record.transcription : response.text,
            ...(typeof record.summary === 'string' ? { summary: record.summary } : {}),
            ...(typeof record.language === 'string' ? { languageDetected: record.language } : {}),
          };
        }
        return { transcription: response.text.trim() };
      } catch {
        return { transcription: response.text.trim() };
      }
    },
  };
}

export interface TtsProvider {
  readonly id: string;
  readonly available: boolean;
  readonly unavailableReason?: string;
  /**
   * #258 slice 8: true when synthesis streams provider chunks into a
   * progressive transcode. Streaming is synthesis-side only — the call
   * still resolves with one complete, validated Ogg Opus buffer, and a
   * mid-stream failure rejects instead of yielding partial audio.
   */
  readonly streamingSynthesis: boolean;
  /**
   * #258 slice 9: true when the implementation serves stored designed
   * voices (`voice_…` ids with a consented ownership record). Providers
   * without stored-voice support refuse designed voices with a typed
   * error; they never silently substitute a catalog voice.
   */
  readonly storedVoices: boolean;
  /**
   * #258 slice 13: true when the implementation can clone a voice from
   * samples under the clone consent gate (Google Voices replication,
   * which verifies a consent recording provider-side). Providers
   * without a cloning contract refuse typed; they never fake a clone
   * from a design prompt or a catalog voice.
   */
  readonly voiceCloning: boolean;
  synthesizeVoice(text: string, voiceNameOverride?: string | VoiceProfile, options?: TtsSynthesisOptions): Promise<Buffer>;
  /**
   * Present only when the implementation can store designed voices
   * (Google). Creation requires the consent attestation and returns the
   * durable record the caller persists with the voice profile.
   */
  createDesignedVoice?(name: string, description: string, baseVoice: string | undefined, consent: DesignedVoiceConsentAttestation): Promise<DesignedVoiceRecord>;
  /**
   * #258 slice 13: present only when the implementation can clone a
   * voice from samples (Google). Requires the clone consent
   * attestation and validated samples; returns the durable record
   * (clone consent statement + hash-only provenance) for the caller
   * to persist with the voice profile. Raw samples are discarded by
   * the provider call; opt-in encrypted retention for re-cloning is
   * layered on by the lifecycle (#258 slice 14), never by providers.
   */
  cloneVoiceFromSamples?(name: string, samples: CloneVoiceSamples, consent: CloneConsentAttestation): Promise<DesignedVoiceRecord>;
  /** Why cloning refuses, when the implementation has no cloning contract. */
  readonly cloningUnavailableReason?: string;
  /**
   * #258 slice 10: provider-side deletion, present only when the
   * provider has a deletion contract (Google Voices API `delete`).
   * Resolves 'deleted' or 'already_absent'; failures throw typed so a
   * local tombstone never overstates the provider outcome.
   */
  deleteDesignedVoice?(providerVoiceId: string): Promise<'deleted' | 'already_absent'>;
  /** Provider-side presence check (Google Voices API `get`), when supported. */
  getDesignedVoiceState?(providerVoiceId: string): Promise<'present' | 'absent'>;
  /** Why designed voices refuse, when the implementation cannot store them. */
  readonly designedVoiceUnavailableReason?: string;
}

export class TtsUnavailableError extends Error {
  readonly provider: string;
  constructor(provider: string, reason: string) {
    super(`Voice synthesis is unavailable: ${reason}`);
    this.name = 'TtsUnavailableError';
    this.provider = provider;
  }
}

export function createUnavailableTts(reason: string): TtsProvider {
  return {
    id: 'unavailable',
    available: false,
    unavailableReason: reason,
    streamingSynthesis: false,
    storedVoices: false,
    voiceCloning: false,
    cloningUnavailableReason: 'Voice cloning is unavailable: no speech provider is configured, so there is no cloning contract to clone a voice under.',
    async synthesizeVoice(): Promise<Buffer> {
      throw new TtsUnavailableError('unavailable', reason);
    },
  };
}

export type TtsProviderId = 'google' | 'openai-compatible';

const TTS_PROVIDER_IDS: readonly TtsProviderId[] = ['google', 'openai-compatible'];

export type TtsSelection =
  | { provider: 'google'; streaming: boolean; chunkIdleTimeoutMs: number }
  | { provider: 'openai-compatible'; config: OpenAiTtsConfig };

type ProviderEnv = Record<string, string | undefined>;

/**
 * Resolves the `TTS_PROVIDER` selection with slice 2's fail-closed
 * discipline: `google` (the default) or `openai-compatible` with a fully
 * validated speech-endpoint configuration. Throws a teaching error on an
 * unknown value or incomplete configuration; `doctor` surfaces it as a
 * failure and the slot builder degrades it to a typed unavailable reason.
 */
export function resolveTtsSelection(env: ProviderEnv = process.env): TtsSelection {
  const raw = env.TTS_PROVIDER?.trim().toLowerCase() || 'google';
  if (!(TTS_PROVIDER_IDS as readonly string[]).includes(raw)) {
    throw new Error(
      `TTS_PROVIDER must be one of ${TTS_PROVIDER_IDS.join(', ')} (got "${env.TTS_PROVIDER}"). ` +
      'Unset TTS_PROVIDER to keep the Google default.',
    );
  }
  // Slice 8: the streaming knobs validate for every selection, so an
  // invalid TTS_STREAMING fails doctor loudly instead of being ignored
  // by whichever implementation happens to be selected.
  const streamingConfig = resolveTtsStreamingConfig(env);
  if (raw === 'openai-compatible') {
    return { provider: raw, config: resolveOpenAiTtsConfig(env) };
  }
  return { provider: 'google', streaming: streamingConfig.streaming, chunkIdleTimeoutMs: streamingConfig.chunkIdleTimeoutMs };
}

export interface TtsSlotOptions {
  /** Google credential route, mirroring GEMINI_PROVIDER. */
  geminiProvider: 'vertex' | 'api_key' | 'auto';
  geminiApiKey?: string;
  /** Which TTS implementation fills the slot; defaults to Google. */
  ttsProvider?: TtsProviderId;
  /** Resolved speech-endpoint configuration for the OpenAI-compatible selection. */
  openaiTtsConfig?: OpenAiTtsConfig;
  /** Streaming synthesis for the Google implementation (slice 8); defaults on. */
  streaming?: boolean;
  /** Longest silence allowed between streamed audio chunks (slice 8). */
  chunkIdleTimeoutMs?: number;
  /** Test seam; production builds the Google synthesizer on the route above. */
  createGoogleTts?: () => TtsProvider;
  /** Test seam; production builds the OpenAI-compatible synthesizer from its config. */
  createOpenAiTts?: () => TtsProvider;
}

/**
 * Builds the TTS slot. Google is the default implementation; on the
 * `api_key` route without a key there is no credential to speak with, so
 * the slot reports unavailable instead of failing mid-reply. Vertex/auto
 * routes resolve gcloud lazily at call time (doctor verifies that route),
 * so the slot is available and call failures stay typed. The
 * OpenAI-compatible selection speaks through its configured speech
 * endpoint, independent of the LLM provider and the Google route.
 */
export function createTtsProvider(options: TtsSlotOptions): TtsProvider {
  if (options.ttsProvider === 'openai-compatible') {
    if (options.createOpenAiTts) return options.createOpenAiTts();
    if (!options.openaiTtsConfig) {
      return createUnavailableTts(
        'TTS_PROVIDER=openai-compatible requires a resolved OPENAI_COMPATIBLE_TTS_* configuration; voice synthesis is unavailable until it is complete',
      );
    }
    return new OpenAiCompatibleTtsProvider(options.openaiTtsConfig);
  }
  if (options.geminiProvider === 'api_key' && !options.geminiApiKey?.trim()) {
    return createUnavailableTts(
      'GEMINI_PROVIDER=api_key requires GEMINI_API_KEY for voice notes; the LLM provider selection does not provide text-to-speech',
    );
  }
  if (options.createGoogleTts) return options.createGoogleTts();
  return new VoiceSynthesizer({
    vertexOnly: options.geminiProvider === 'vertex',
    provider: options.geminiProvider,
    apiKey: options.geminiApiKey,
    streaming: options.streaming,
    chunkIdleTimeoutMs: options.chunkIdleTimeoutMs,
  });
}

/**
 * Builds the TTS slot from the environment — the one construction path
 * every composition root (server, capabilities, doctor-adjacent checks)
 * uses, so they can never disagree about which synthesizer speaks.
 * Configuration errors degrade to an unavailable slot carrying the
 * teaching reason; the typed refusal surfaces as 503, never a crash.
 */
export function createTtsProviderFromEnv(env: ProviderEnv = process.env): TtsProvider {
  let selection: TtsSelection;
  try {
    selection = resolveTtsSelection(env);
  } catch (err) {
    return createUnavailableTts(err instanceof Error ? err.message : String(err));
  }
  if (selection.provider === 'openai-compatible') {
    return createTtsProvider({
      geminiProvider: 'vertex',
      ttsProvider: 'openai-compatible',
      openaiTtsConfig: selection.config,
    });
  }
  try {
    const { provider } = resolveGeminiProviderConfig(env);
    return createTtsProvider({
      geminiProvider: provider,
      geminiApiKey: env.GEMINI_API_KEY,
      streaming: selection.streaming,
      chunkIdleTimeoutMs: selection.chunkIdleTimeoutMs,
    });
  } catch {
    // GEMINI_PROVIDER=api_key without a key: the typed 503 refusal, as before.
    return createTtsProvider({ geminiProvider: 'api_key', geminiApiKey: undefined });
  }
}
