import type { LlmProvider } from './providers/llm-provider';
import {
  createTranscriptionProvider,
  type TranscriptionProvider,
  type TranscriptionResult,
} from './providers/speech';

/**
 * The transcription facade every transport consumes. Since #258 slice 3 it
 * delegates to the transcription capability slot: an audio-capable provider
 * transcribes exactly as before, and a provider without audio input
 * surfaces the slot's typed `TranscriptionUnavailableError` — transports
 * already degrade to the honest voice-note label on any transcription
 * failure, so an unavailable slot never fabricates a transcript.
 */
export class AudioTranscriber {
  private readonly slot: TranscriptionProvider;

  constructor(provider: LlmProvider) {
    this.slot = createTranscriptionProvider(provider);
  }

  /** Whether the active provider can transcribe audio at all. */
  get available(): boolean {
    return this.slot.available;
  }

  get unavailableReason(): string | undefined {
    return this.slot.unavailableReason;
  }

  /**
   * Transcribes a WhatsApp audio message buffer using provider multimodal inference
   */
  async transcribeAudio(audioBuffer: Buffer | Uint8Array, mimeType = 'audio/ogg; codecs=opus'): Promise<TranscriptionResult> {
    return this.slot.transcribe(audioBuffer, mimeType);
  }
}
