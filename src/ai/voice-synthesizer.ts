import { isRecord } from './response-validation';
import {
  assertCloneConsent,
  assertDesignedVoiceConsent,
  assertDesignedVoiceUsable,
  buildClonedVoiceRecord,
  buildDesignedVoiceRecord,
  designedVoiceState,
  isDesignedVoiceId,
  syntheticAudioDisclosure,
  validateCloneSamples,
  type CloneConsentAttestation,
  type CloneVoiceSamples,
  type DesignedVoiceConsentAttestation,
  type SyntheticAudioDisclosure,
} from '../domain/designed-voices';
import type { DesignedVoiceRecord, ModeratorPersona, VoiceProfile } from '../domain/types';
import { createHash } from 'node:crypto';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import { buildGcloudEnv } from '../spawn-env';
import {
  isOggContainer,
  transcodeStreamToOggOpus,
  transcodeToOggOpus,
  transcodeWavSegments,
  type OpusTranscoder,
  type StreamOpusTranscoder,
} from './audio-opus';
import {
  AsyncQueue,
  buildWavBuffer,
  chunkSpeechTextByBytes,
  combineSignals,
  readSseAudioChunks,
  TtsStreamError,
  WavPcmExtractor,
  type TtsSynthesisOptions,
} from './tts-stream';

/**
 * Shared speech-text cleaning for every TTS implementation: strips emojis
 * and markdown markers no engine should pronounce, and turns a "|||"
 * bubble marker into a sentence break.
 */
export function cleanTextForSpeech(text: string): string {
  return text
    .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F1E0}-\u{1F1FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu, '')
    .replace(/[*_~`#]/g, '')
    .replace(/\s*\|{3}\s*/g, '. ')
    .trim();
}

export function selectVoiceProfile(persona: ModeratorPersona, chatId: string): VoiceProfile | string | undefined {
  // #258 slice 10: a revoked/deleted designed voice is never selected,
  // even if a stale enabled flag survived — selection fails closed to
  // the remaining profiles instead of picking a voice that must refuse.
  const active = persona.voiceProfiles?.filter(profile => profile.enabled
    && (!profile.designed || designedVoiceState(profile.designed) === 'active')) ?? [];
  if (!active.length) return persona.voiceName;
  // Stable pseudo-random distribution: a contact hears the same voice on successive turns.
  const sorted = active.toSorted((a,b)=>a.id.localeCompare(b.id));
  const index = createHash('sha256').update(chatId).digest().readUInt32BE(0) % sorted.length;
  return sorted[index];
}

export class VoiceCreationError extends Error {
  constructor(readonly status: number) { super('Google Cloud voice creation failed (' + status + ')'); }
}

/** #258 slice 10: provider-side deletion failed; carries only the status. */
export class VoiceDeletionError extends Error {
  constructor(readonly status: number) { super('Google Cloud voice deletion failed (' + status + ')'); }
}

class GeminiTtsError extends Error {
  constructor(readonly status: number) { super('Gemini TTS failed (' + status + ')'); }
}

/**
 * A streaming Gemini failure. `audioStarted` separates the two fallback
 * disciplines: before any audio byte, the buffered same-model request
 * may still succeed; after audio started, the partial stream is
 * discarded and only the full re-synthesis fallback (Chirp) may run.
 */
class GeminiStreamError extends Error {
  readonly status: number;
  readonly audioStarted: boolean;
  constructor(message: string, status: number, audioStarted: boolean) {
    super(message);
    this.name = 'GeminiStreamError';
    this.status = status;
    this.audioStarted = audioStarted;
  }
}

const MAX_AUDIO_BYTES = 20_000_000;
/** Chirp's text:synthesize request limit is 5000 UTF-8 bytes; stay under it. */
const CHIRP_MAX_TEXT_BYTES = 4500;


export interface VoiceSynthesizerOptions {
  languageCode?: string;
  voiceName?: string;
  ssmlGender?: 'MALE' | 'FEMALE';
  speakingRate?: number;
  vertexOnly?: boolean;
  /**
   * Credential route, mirroring GEMINI_PROVIDER: 'vertex' uses gcloud, 'api_key' uses GEMINI_API_KEY
   * on the Gemini Developer API (no gcloud needed), 'auto' tries gcloud first and then the key.
   */
  provider?: 'vertex' | 'api_key' | 'auto';
  apiKey?: string;
  /** Slice 8: stream Gemini TTS over SSE into a progressive transcode. Defaults on. */
  streaming?: boolean;
  /** Longest silence allowed between streamed audio chunks (slice 8). */
  chunkIdleTimeoutMs?: number;
  /** Server-side test seam; production keeps Google Cloud credentials and global fetch. */
  authProvider?: () => Promise<{ token: string; project: string }>;
  fetcher?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Test seams; production uses the shared ffmpeg media pipeline. */
  transcode?: OpusTranscoder;
  transcodeStream?: StreamOpusTranscoder;
}

export class VoiceSynthesizer {
  /** #258 slice 3: this class is the Google implementation of the TTS slot. */
  readonly id = 'google-tts';
  readonly available = true;
  readonly streamingSynthesis: boolean;
  /** #258 slice 9: Google serves stored designed voices. */
  readonly storedVoices = true;
  /** #258 slice 13: Google Voices replication clones from samples. */
  readonly voiceCloning = true;
  private languageCode: string;
  private voiceName?: string;
  private ssmlGender: 'MALE' | 'FEMALE';
  private speakingRate: number;
  private readonly vertexOnly: boolean;
  private readonly provider: 'vertex' | 'api_key' | 'auto';
  private readonly apiKey?: string;
  private accessToken?: string;
  private tokenExpiresAt = 0;
  private project?: string;
  private readonly authProvider?: () => Promise<{ token: string; project: string }>;
  private readonly fetcher: (input: string, init?: RequestInit) => Promise<Response>;
  private readonly streaming: boolean;
  private readonly chunkIdleTimeoutMs: number;
  private readonly transcode: OpusTranscoder;
  private readonly transcodeStream: StreamOpusTranscoder;

  constructor(options: VoiceSynthesizerOptions = {}) {
    this.languageCode = options.languageCode ?? 'ar-XA';
    this.voiceName = options.voiceName ?? 'kore'; // Default to Gemini 3.8 Flash TTS 'kore'
    this.ssmlGender = options.ssmlGender ?? 'MALE';
    this.speakingRate = options.speakingRate ?? 1.0;
    this.vertexOnly = options.vertexOnly ?? process.env.GEMINI_PROVIDER === 'vertex';
    this.provider = options.provider ?? (this.vertexOnly ? 'vertex' : 'auto');
    this.apiKey = options.apiKey?.trim() || undefined;
    this.authProvider = options.authProvider;
    this.fetcher = options.fetcher ?? fetch;
    this.streaming = options.streaming ?? true;
    this.streamingSynthesis = this.streaming;
    this.chunkIdleTimeoutMs = options.chunkIdleTimeoutMs ?? 15_000;
    this.transcode = options.transcode ?? transcodeToOggOpus;
    this.transcodeStream = options.transcodeStream ?? transcodeStreamToOggOpus;
  }

  setVoiceName(name: string) {
    this.voiceName = name;
  }

  private async getAuth(): Promise<{ token: string; project: string }> {
    if (this.authProvider) return this.authProvider();
    const now = Date.now();
    if (this.accessToken && this.project && now < this.tokenExpiresAt - 60_000) {
      return { token: this.accessToken, project: this.project };
    }

    try {
      if (!this.project) {
        const envProject = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCP_PROJECT;
        if (envProject?.trim()) {
          this.project = envProject.trim();
        } else {
          const proc = Bun.spawn(['gcloud', 'config', 'get-value', 'project'], { stdout: 'pipe', stderr:'ignore', timeout:15000, killSignal:'SIGKILL', env: buildGcloudEnv() });
          this.project = (await new Response(proc.stdout).text()).trim();
          if (await proc.exited !== 0 || this.project === '(unset)') this.project = undefined;
        }
        if (!this.project) {
          throw new Error('Google Cloud Project ID is not configured (set GOOGLE_CLOUD_PROJECT environment variable or configure gcloud)');
        }
      }

      const account = process.env.GOOGLE_CLOUD_ACCOUNT?.trim();
      const tokenProc = Bun.spawn(['gcloud', 'auth', 'print-access-token', ...(account ? ['--account',account] : [])], { stdout: 'pipe', stderr:'ignore', timeout:15000, killSignal:'SIGKILL', env: buildGcloudEnv() });
      const token = (await new Response(tokenProc.stdout).text()).trim();
      if (await tokenProc.exited !== 0 || !token) throw new Error('gcloud returned no usable access token');
      this.accessToken = token;
      this.tokenExpiresAt = Date.now() + 50 * 60 * 1000;

      return { token, project: this.project };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to retrieve gcloud credentials: ${msg}`, { cause: err });
    }
  }

  /** Picks the TTS credential route; 'auto' falls back to the API key only when gcloud is unusable. */
  private async resolveTtsAuth(): Promise<{ token: string; project: string } | { apiKey: string }> {
    if (this.provider === 'api_key') {
      if (!this.apiKey) throw new Error('GEMINI_PROVIDER=api_key requires GEMINI_API_KEY for voice notes');
      return { apiKey: this.apiKey };
    }
    if (this.provider === 'auto' && this.apiKey && !this.authProvider) {
      try { return await this.getAuth(); } catch { return { apiKey: this.apiKey }; }
    }
    return this.getAuth();
  }

  /**
   * Creates a persistent Google Cloud voice; never retries a billable
   * create request. #258 slice 9: the consent attestation is required
   * before the provider call, and the durable record is returned for
   * the caller to persist with the voice profile.
   */
  async createDesignedVoice(name: string, description: string, baseVoice: string | undefined, consent: DesignedVoiceConsentAttestation): Promise<DesignedVoiceRecord> {
    assertDesignedVoiceConsent(consent);
    const { token, project } = await this.getAuth();
    const response = await this.fetcher(
      'https://aiplatform.googleapis.com/v1beta1/projects/' + encodeURIComponent(project) + '/locations/global/voices',
      {
        method:'POST', signal:AbortSignal.timeout(60000),
        headers:{'Authorization':'Bearer ' + token,'Content-Type':'application/json'},
        body:JSON.stringify({store:true,voice:{type:'VOICE_TYPE_PROMPTED',displayName:name,prompted:{
          input:description,...(baseVoice ? {baseVoice} : {})
        }}})
      }
    );
    if (!response.ok) throw new VoiceCreationError(response.status);
    const result:unknown = await response.json();
    if (!isRecord(result) || typeof result.id !== 'string' || !isDesignedVoiceId(result.id)) {
      throw new Error('Voice creation returned no valid stored voice ID');
    }
    return buildDesignedVoiceRecord(result.id, consent.createdBy);
  }

  /**
   * #258 slice 13: clones a voice from samples via the Voices API
   * replication type (`VOICE_TYPE_REPLICATED`, stored). The clone
   * consent attestation and bounded sample validation run before any
   * credential or provider call; the provider additionally verifies
   * the consent recording (same speaker reading the consent statement)
   * before creating the voice. Samples live only in this call's
   * memory — the durable record keeps hashes, never the audio;
   * opt-in encrypted retention is the lifecycle's layer (#258 slice
   * 14). Never retries a billable create request.
   */
  async cloneVoiceFromSamples(name: string, samples: CloneVoiceSamples, consent: CloneConsentAttestation | undefined): Promise<DesignedVoiceRecord> {
    assertCloneConsent(consent);
    validateCloneSamples(samples);
    const { token, project } = await this.getAuth();
    const response = await this.fetcher(
      'https://aiplatform.googleapis.com/v1beta1/projects/' + encodeURIComponent(project) + '/locations/global/voices',
      {
        method: 'POST', signal: AbortSignal.timeout(120000),
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ store: true, voice: { type: 'VOICE_TYPE_REPLICATED', displayName: name, replicated: {
          source_audio: { mime_type: 'audio/wav', data: samples.sourceAudio.toString('base64') },
          consent_audio: { mime_type: 'audio/wav', data: samples.consentAudio.toString('base64') },
        } } }),
      },
    );
    if (!response.ok) throw new VoiceCreationError(response.status);
    const result: unknown = await response.json();
    if (!isRecord(result) || typeof result.id !== 'string' || !isDesignedVoiceId(result.id)) {
      throw new Error('Voice cloning returned no valid stored voice ID');
    }
    return buildClonedVoiceRecord(result.id, consent, samples);
  }

  /**
   * #258 slice 10: deletes a stored voice provider-side via the Voices
   * API `delete` method (custom verb on the voice resource). A 404 is
   * an honest 'already_absent' — the desired end state already holds;
   * every other failure throws typed so the local tombstone can say
   * provider deletion is still pending instead of claiming success.
   */
  async deleteDesignedVoice(providerVoiceId: string): Promise<'deleted' | 'already_absent'> {
    if (!isDesignedVoiceId(providerVoiceId)) throw new VoiceDeletionError(400);
    const { token, project } = await this.getAuth();
    const response = await this.fetcher(
      'https://aiplatform.googleapis.com/v1/projects/' + encodeURIComponent(project) + '/locations/global/voices/' + encodeURIComponent(providerVoiceId) + ':delete',
      {
        method: 'DELETE', signal: AbortSignal.timeout(60000),
        headers: { 'Authorization': 'Bearer ' + token },
      },
    );
    if (response.ok) return 'deleted';
    if (response.status === 404) return 'already_absent';
    throw new VoiceDeletionError(response.status);
  }

  /** Provider-side presence via the Voices API `get` method. */
  async getDesignedVoiceState(providerVoiceId: string): Promise<'present' | 'absent'> {
    if (!isDesignedVoiceId(providerVoiceId)) throw new VoiceDeletionError(400);
    const { token, project } = await this.getAuth();
    const response = await this.fetcher(
      'https://aiplatform.googleapis.com/v1/projects/' + encodeURIComponent(project) + '/locations/global/voices/' + encodeURIComponent(providerVoiceId) + ':get',
      {
        method: 'GET', signal: AbortSignal.timeout(60000),
        headers: { 'Authorization': 'Bearer ' + token },
      },
    );
    if (response.ok) return 'present';
    if (response.status === 404) return 'absent';
    throw new VoiceDeletionError(response.status);
  }

  /** Transcodes synthesized audio to WhatsApp Ogg Opus via the shared media pipeline. */
  private async transcodeWavToOpus(wavBuffer: Buffer, disclosure?: SyntheticAudioDisclosure): Promise<Buffer> {
    return this.transcode(wavBuffer, disclosure);
  }

  private geminiRequest(
    text: string,
    voiceName: string,
    auth: { token: string; project: string } | { apiKey: string },
    profile: VoiceProfile | undefined,
    stream: boolean,
  ): { url: string; headers: Record<string, string>; body: string; model: string } {
    // Normalize voice name to standard Gemini voice (kore, puck, fenrir, aoede, charon)
    const strippedVoice = voiceName.replace(/^ar-XA-Chirp3-HD-/, '') || 'Kore';
    const normalizedVoice = profile ? strippedVoice : strippedVoice.charAt(0).toUpperCase() + strippedVoice.slice(1);
    const model = profile?.model || process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';
    // Vertex and the Gemini Developer API accept the same single-speaker body:
    // a verbatim transcript, turn-level speechMetadata.style, and speechConfig.voiceConfig.voice.
    const viaApiKey = 'apiKey' in auth;
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    const url = viaApiKey
      ? `https://generativelanguage.googleapis.com/v1beta/models/${model}:${action}`
      : `https://aiplatform.googleapis.com/v1/projects/${auth.project}/locations/global/publishers/google/models/${model}:${action}`;
    return {
      url,
      model,
      headers: viaApiKey
        ? { 'Content-Type': 'application/json', 'x-goog-api-key': auth.apiKey }
        : {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${auth.token}`,
            'x-goog-api-client': 'vertex-agent-studio-getcode/1'
          },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text, ...(profile?.style.trim() ? {speechMetadata:{style:profile.style.trim()}} : {}) }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: { voice: normalizedVoice }
          }
        }
      }),
    };
  }

  /**
   * Synthesizes audio using Google Gemini 3.8 Flash TTS on the global Agent Platform endpoint
   */
  private async synthesizeWithGeminiTts(
    text: string,
    voiceName: string,
    auth: { token: string; project: string } | { apiKey: string },
    profile?: VoiceProfile,
    options: TtsSynthesisOptions = {},
  ): Promise<Buffer> {
    const request = this.geminiRequest(text, voiceName, auth, profile, false);
    const res = await this.fetcher(request.url, {
      method: 'POST',
      signal: combineSignals([AbortSignal.timeout(60000), options.signal]),
      headers: request.headers,
      body: request.body,
    });

    if (!res.ok) {
      throw new GeminiTtsError(res.status);
    }

    const data: unknown = await res.json();
    const candidate: unknown = isRecord(data) && Array.isArray(data.candidates) ? data.candidates[0] : undefined;
    const content = isRecord(candidate) ? candidate.content : undefined;
    const parts: unknown[] = isRecord(content) && Array.isArray(content.parts) ? content.parts : [];
    const audio = parts
      .map((part) => isRecord(part) && isRecord(part.inlineData) ? part.inlineData.data : undefined)
      .find((value) => typeof value === 'string' && value.length > 0);
    if (typeof audio !== 'string') {
      throw new Error('gemini-3.8-flash-tts returned no audio inlineData');
    }

    const wavBuffer = Buffer.from(audio, 'base64');
    // #258 slice 13: stored-voice audio carries its synthetic-audio
    // disclosure in the Ogg container comment.
    return this.transcodeWavToOpus(wavBuffer, syntheticAudioDisclosure(profile));
  }

  /**
   * Streaming Gemini TTS (slice 8): `streamGenerateContent` SSE audio
   * chunks feed a progressive transcode as they arrive. Streamed audio
   * is raw PCM (the mime type carries the rate) or a WAV stream; both
   * are sniffed from the first bytes. Failures carry whether any audio
   * had started, which decides the fallback discipline upstream.
   */
  private async synthesizeWithGeminiTtsStreaming(
    text: string,
    voiceName: string,
    auth: { token: string; project: string } | { apiKey: string },
    profile: VoiceProfile | undefined,
    options: TtsSynthesisOptions,
  ): Promise<Buffer> {
    const startedAt = Date.now();
    const signal = combineSignals([AbortSignal.timeout(60000), options.signal]);
    const request = this.geminiRequest(text, voiceName, auth, profile, true);
    let audioStarted = false;
    let bytesReceived = 0;
    const onFirstAudio = (ms: number) => {
      logEvent('info', 'voice_synthesis_first_audio', { provider: this.id, ms });
      options.onProgress?.({ phase: 'transcoding', bytesReceived, firstAudioMs: ms });
    };
    try {
      const res = await this.fetcher(request.url, {
        method: 'POST',
        signal,
        headers: request.headers,
        body: request.body,
      });
      if (!res.ok) throw new GeminiTtsError(res.status);
      if (!res.body) throw new Error('gemini-3.8-flash-tts returned no audio inlineData');
      const chunks = readSseAudioChunks(res.body, {
        maxBytes: MAX_AUDIO_BYTES,
        idleTimeoutMs: this.chunkIdleTimeoutMs,
        signal,
      });
      const iterator = chunks[Symbol.asyncIterator]();
      // Pull the first audio chunk to sniff the stream format before the
      // transcoder starts; a failure here is a pre-audio failure.
      let head = Buffer.alloc(0);
      let mimeType: string | undefined;
      const buffered: Buffer[] = [];
      while (head.length < 4) {
        const next = await iterator.next();
        if (next.done) break;
        audioStarted = true;
        bytesReceived += next.value.bytes.length;
        mimeType = mimeType ?? next.value.mimeType;
        buffered.push(next.value.bytes);
        head = Buffer.concat(buffered);
      }
      if (!audioStarted) throw new Error('gemini-3.8-flash-tts returned no audio inlineData');
      options.onProgress?.({ phase: 'first-audio', bytesReceived, firstAudioMs: Date.now() - startedAt });
      const queue = new AsyncQueue<Buffer>(16);
      const producer = (async () => {
        try {
          for (const piece of buffered) await queue.push(piece);
          for (;;) {
            const next = await iterator.next();
            if (next.done) break;
            bytesReceived += next.value.bytes.length;
            await queue.push(next.value.bytes);
          }
          queue.end();
        } catch (err) {
          queue.fail(err);
        }
      })();
      producer.catch(() => undefined);
      let audio: Buffer;
      if (head.toString('ascii', 0, 4) === 'RIFF') {
        async function* segments() { yield queue; }
        audio = await transcodeWavSegments(segments(), this.transcodeStream, { signal, onFirstAudio, startedAt, disclosure: syntheticAudioDisclosure(profile) });
      } else {
        const rateMatch = mimeType?.match(/rate=(\d+)/);
        const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
        audio = await this.transcodeStream(queue, {
          input: 'pcm',
          sampleRate: Number.isFinite(sampleRate) && sampleRate >= 8000 && sampleRate <= 192_000 ? sampleRate : 24000,
          channels: 1,
          signal,
          onFirstAudio,
          startedAt,
          disclosure: syntheticAudioDisclosure(profile),
        });
      }
      await producer;
      if (!isOggContainer(audio)) throw new Error('gemini-3.8-flash-tts streaming produced no valid Ogg Opus audio');
      options.onProgress?.({ phase: 'complete', bytesReceived, totalMs: Date.now() - startedAt });
      return audio;
    } catch (err) {
      if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) throw err;
      if (err instanceof GeminiTtsError) throw err;
      if (err instanceof TtsStreamError) throw new GeminiStreamError(err.message, err.status, audioStarted);
      const detail = err instanceof Error ? err.message : String(err);
      throw new GeminiStreamError(detail, 503, audioStarted);
    }
  }

  /** One Chirp request; returns the decoded audio buffer. */
  private async synthesizeChirpChunk(
    text: string,
    chirpVoice: string,
    encoding: 'OGG_OPUS' | 'LINEAR16',
    auth: { token: string; project: string },
    signal: AbortSignal,
  ): Promise<Buffer> {
    const response = await this.fetcher('https://texttospeech.googleapis.com/v1/text:synthesize', {
      method: 'POST',
      signal,
      headers: {
        'Authorization': `Bearer ${auth.token}`,
        'X-Goog-User-Project': auth.project,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        input: { text },
        voice: {
          languageCode: this.languageCode,
          name: chirpVoice,
          ssmlGender: this.ssmlGender
        },
        audioConfig: {
          audioEncoding: encoding,
          speakingRate: this.speakingRate
        }
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Google Cloud Text-to-Speech fallback failed (${response.status}): ${errText}`);
    }

    const data: unknown = await response.json();
    if (!isRecord(data) || typeof data.audioContent !== 'string' || !data.audioContent) {
      throw new Error('Google Cloud Text-to-Speech returned empty audioContent');
    }
    return Buffer.from(data.audioContent, 'base64');
  }

  /** One LINEAR16 WAV segment per Chirp text chunk, synthesized lazily in order. */
  private async *chirpSegments(
    chunks: string[],
    chirpVoice: string,
    auth: { token: string; project: string },
    signal: AbortSignal,
  ): AsyncGenerator<AsyncGenerator<Buffer>> {
    for (const chunk of chunks) {
      const wav = await this.synthesizeChirpChunk(chunk, chirpVoice, 'LINEAR16', auth, signal);
      yield (async function* () { yield wav; })();
    }
  }

  /**
   * Chirp 3 HD fallback with chunked-request parity (slice 8): text
   * over the request byte limit synthesizes as sequential LINEAR16
   * chunks joined progressively at the PCM level, so long replies
   * transcode while later chunks still synthesize. Single-chunk text
   * keeps the native OGG_OPUS passthrough.
   */
  private async synthesizeWithChirp(
    cleanedText: string,
    requestedVoice: string,
    auth: { token: string; project: string },
    options: TtsSynthesisOptions,
  ): Promise<Buffer> {
    const chirpVoice = requestedVoice.startsWith('ar-XA') ? requestedVoice : `ar-XA-Chirp3-HD-Fenrir`;
    const signal = combineSignals([AbortSignal.timeout(60000), options.signal]);
    const chunks = chunkSpeechTextByBytes(cleanedText, CHIRP_MAX_TEXT_BYTES);
    const [onlyChunk] = chunks;
    if (chunks.length === 1 && onlyChunk !== undefined) {
      return this.synthesizeChirpChunk(onlyChunk, chirpVoice, 'OGG_OPUS', auth, signal);
    }
    if (this.streaming) {
      return transcodeWavSegments(this.chirpSegments(chunks, chirpVoice, auth, signal), this.transcodeStream, { signal });
    }
    const extractor = new WavPcmExtractor();
    const pcmPieces: Buffer[] = [];
    let first = true;
    for (const chunk of chunks) {
      if (!first) extractor.beginSegment();
      first = false;
      const wav = await this.synthesizeChirpChunk(chunk, chirpVoice, 'LINEAR16', auth, signal);
      pcmPieces.push(...extractor.push(wav));
    }
    extractor.finish();
    if (!extractor.format) throw new Error('Google Cloud Text-to-Speech returned empty audioContent');
    return this.transcode(buildWavBuffer(extractor.format, Buffer.concat(pcmPieces)));
  }

  /**
   * Synthesizes Arabic text into native WhatsApp-compatible OGG Opus PTT audio buffer
   * Tries Gemini 3.8 Flash TTS first, and falls back gracefully to Chirp 3 HD if needed.
   */
  async synthesizeVoice(text: string, voiceNameOverride?: string | VoiceProfile, options: TtsSynthesisOptions = {}): Promise<Buffer> {
    const auth = await this.resolveTtsAuth();

    const cleanedText = cleanTextForSpeech(text);

    if (!cleanedText) {
      throw new Error('No synthesizable text after cleaning');
    }

    const profile = typeof voiceNameOverride === 'object' ? voiceNameOverride : undefined;
    const requestedVoice = (typeof voiceNameOverride === 'string' ? voiceNameOverride : profile?.voice) || this.voiceName || 'Kore';
    // #258 slice 9: a designed voice speaks only with its consented
    // ownership record; unknown/unowned ids refuse typed, never fall
    // back to another voice.
    assertDesignedVoiceUsable(requestedVoice, profile, this.id);

    // 1. Primary: Try Gemini 3.8 Flash TTS (streaming first when enabled)
    try {
      logEvent('info', 'voice_synthesis_started', { model: profile?.model || process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts' });
      if (this.streaming) {
        try {
          return await this.synthesizeWithGeminiTtsStreaming(cleanedText, requestedVoice, auth, profile, options);
        } catch (streamErr: unknown) {
          // A pre-audio stream failure earns one buffered same-model
          // attempt; auth rejections and caller aborts never retry, and
          // a mid-stream failure discards the partial stream outright.
          const preAudio = streamErr instanceof GeminiTtsError
            || (streamErr instanceof GeminiStreamError && !streamErr.audioStarted);
          const authFailure = (streamErr instanceof GeminiTtsError || streamErr instanceof GeminiStreamError)
            && (streamErr.status === 401 || streamErr.status === 403);
          if (!preAudio || authFailure) throw streamErr;
          logEvent('warn', 'voice_synthesis_stream_fallback', { from: 'gemini-streaming', to: 'gemini-buffered', error: describeErrorDetail(streamErr) });
          return await this.synthesizeWithGeminiTts(cleanedText, requestedVoice, auth, profile, options);
        }
      }
      return await this.synthesizeWithGeminiTts(cleanedText, requestedVoice, auth, profile, options);
    } catch (err: unknown) {
      // The Chirp 3 HD fallback needs Google Cloud credentials, which the API-key route does not have.
      const status = err instanceof GeminiTtsError || err instanceof GeminiStreamError ? err.status : undefined;
      if (!('token' in auth) || this.vertexOnly || profile || status === 401 || status === 403) throw err;
      if (err instanceof Error && err.name === 'AbortError') throw err;
      logEvent('warn', 'voice_synthesis_fallback', { from: 'gemini-3.8-flash-tts', to: 'chirp3-hd', error: describeErrorDetail(err) });
    }

    // 2. Fallback: Google Cloud Chirp 3 HD
    return this.synthesizeWithChirp(cleanedText, requestedVoice, auth, options);
  }
}
