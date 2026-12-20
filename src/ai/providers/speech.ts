import type { VoiceProfile } from '../../domain/types';
import { isRecord } from '../response-validation';
import { VoiceSynthesizer } from '../voice-synthesizer';
import {
  classifyLlmError,
  type LlmProvider,
} from './llm-provider';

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
  synthesizeVoice(text: string, voiceNameOverride?: string | VoiceProfile): Promise<Buffer>;
  /** Present only when the implementation can store designed voices (Google). */
  createDesignedVoice?(name: string, description: string, baseVoice?: string): Promise<string>;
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
    async synthesizeVoice(): Promise<Buffer> {
      throw new TtsUnavailableError('unavailable', reason);
    },
  };
}

export interface TtsSlotOptions {
  /** Google credential route, mirroring GEMINI_PROVIDER. */
  geminiProvider: 'vertex' | 'api_key' | 'auto';
  geminiApiKey?: string;
  /** Test seam; production builds the Google synthesizer on the route above. */
  createGoogleTts?: () => TtsProvider;
}

/**
 * Builds the TTS slot. The Google synthesizer is the implementation today;
 * on the `api_key` route without a key there is no credential to speak
 * with, so the slot reports unavailable instead of failing mid-reply.
 * Vertex/auto routes resolve gcloud lazily at call time (doctor verifies
 * that route), so the slot is available and call failures stay typed.
 */
export function createTtsProvider(options: TtsSlotOptions): TtsProvider {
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
  });
}
