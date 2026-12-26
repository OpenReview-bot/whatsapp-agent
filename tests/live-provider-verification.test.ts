import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createLlmProvider } from '../src/ai/provider-config';
import { VoiceSynthesizer } from '../src/ai/voice-synthesizer';
import type { VoiceProfile } from '../src/domain/types';

/**
 * #718: opt-in live verification against real provider APIs.
 *
 * Every test is skipped unless `LIVE_PROVIDER_TESTS=1` AND that provider's
 * credentials are set, so CI and normal `bun test` runs never call a paid API.
 * When `LIVE_PROVIDER_TESTS=1`, keys stripped by `tests/setup/isolate-data-dir.ts`
 * are read from `.env` (or `LIVE_ENV_FILE`) without printing or logging values.
 * Created voice resources use throwaway names and are deleted in `finally`.
 */

const LIVE = process.env.LIVE_PROVIDER_TESTS === '1';

function loadLiveEnv(): Record<string, string | undefined> {
  if (!LIVE) return {};
  const merged: Record<string, string | undefined> = { ...process.env };
  const envFile = process.env.LIVE_ENV_FILE?.trim() || '.env';
  try {
    const raw = readFileSync(envFile, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (merged[key]?.trim()) continue;
      const value = trimmed.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
      if (value) merged[key] = value;
    }
  } catch {
    // Missing env file simply leaves tests gated on process.env.
  }
  return merged;
}

const liveEnv = loadLiveEnv();
const hasGeminiKey = Boolean(liveEnv.GEMINI_API_KEY?.trim());
const hasGoogleCloud = Boolean(liveEnv.GOOGLE_CLOUD_PROJECT?.trim() || liveEnv.GCP_PROJECT?.trim());
const runVertexVoiceLifecycle = liveEnv.LIVE_VERTEX_VOICES === '1' && hasGoogleCloud;
const hasOpenAiCompatible = Boolean(
  liveEnv.OPENAI_COMPATIBLE_BASE_URL?.trim() &&
  (liveEnv.OPENAI_COMPATIBLE_MODEL?.trim() || liveEnv.LLM_MODEL?.trim()) &&
  liveEnv.OPENAI_COMPATIBLE_API_KEY?.trim(),
);
const hasClaude = Boolean(
  liveEnv.ANTHROPIC_API_KEY?.trim() &&
  (liveEnv.ANTHROPIC_MODEL?.trim() || liveEnv.LLM_MODEL?.trim()),
);

async function cleanupVoice(synth: VoiceSynthesizer, voiceId: string): Promise<void> {
  console.info(`[live:google-voices] cleanup_start voiceId=${voiceId}`);
  const deleteStart = Date.now();
  try {
    const deleted = await synth.deleteDesignedVoice(voiceId);
    const deleteMs = Date.now() - deleteStart;
    console.info(`[live:google-voices] cleanup=${deleted} voiceId=${voiceId} deleteMs=${deleteMs}`);
  } catch (err) {
    console.error(`[live:google-voices] cleanup_failed voiceId=${voiceId}`);
    throw err;
  }
}

async function withVertexEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prevProject = process.env.GOOGLE_CLOUD_PROJECT;
  const prevAccount = process.env.GOOGLE_CLOUD_ACCOUNT;
  const resolvedProject = env.GOOGLE_CLOUD_PROJECT?.trim() || env.GCP_PROJECT?.trim();
  const resolvedAccount = env.GOOGLE_CLOUD_ACCOUNT?.trim();
  if (resolvedProject) process.env.GOOGLE_CLOUD_PROJECT = resolvedProject;
  if (resolvedAccount) process.env.GOOGLE_CLOUD_ACCOUNT = resolvedAccount;
  try {
    return await fn();
  } finally {
    if (prevProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
    else process.env.GOOGLE_CLOUD_PROJECT = prevProject;
    if (prevAccount === undefined) delete process.env.GOOGLE_CLOUD_ACCOUNT;
    else process.env.GOOGLE_CLOUD_ACCOUNT = prevAccount;
  }
}

describe('live provider verification (#718)', () => {
  it.skipIf(!(LIVE && (hasGeminiKey || hasGoogleCloud)))(
    'Gemini LlmProvider performs a minimal generate round-trip',
    async () => {
      const mode = hasGeminiKey ? 'api_key' : 'vertex';
      const provider = createLlmProvider({
        ...liveEnv,
        LLM_PROVIDER: 'gemini',
        GEMINI_PROVIDER: mode,
      });
      const startedAt = Date.now();
      const runGenerate = () =>
        provider.generate(
          [{ role: 'user', parts: [{ type: 'text', text: 'Reply with the single word OK.' }] }],
          {
            model: liveEnv.GEMINI_MODEL?.trim() || provider.models.defaultModel,
            maxOutputTokens: 16,
            deadlineMs: 30_000,
          },
        );
      const result = mode === 'vertex' ? await withVertexEnv(liveEnv, runGenerate) : await runGenerate();
      const latencyMs = Date.now() - startedAt;
      console.info(`[live:gemini:${mode}] pass latencyMs=${latencyMs} chars=${result.text.length}`);
      expect(result.text.trim().length).toBeGreaterThan(0);
    },
    45_000,
  );

  it.skipIf(!(LIVE && hasGeminiKey))(
    'Google TTS (api_key) synthesizes a short Arabic test phrase into Ogg Opus',
    async () => {
      const synth = new VoiceSynthesizer({ provider: 'api_key', apiKey: liveEnv.GEMINI_API_KEY });
      const startedAt = Date.now();
      const audio = await synth.synthesizeVoice('مرحبا، هذا اختبار قصير.', 'Kore');
      const latencyMs = Date.now() - startedAt;
      console.info(`[live:google-tts:api_key] pass latencyMs=${latencyMs} bytes=${audio.byteLength}`);
      expect(audio.byteLength).toBeGreaterThan(0);
    },
    60_000,
  );

  it.skipIf(!(LIVE && runVertexVoiceLifecycle))(
    'Google Voices API creates a throwaway designed voice, synthesizes speech, checks state, and deletes it',
    async () => {
      const synth = new VoiceSynthesizer({ provider: 'vertex' });
      const voiceName = `wa-live-test-${Date.now()}`;
      let createdVoiceId: string | undefined;

      await withVertexEnv(liveEnv, async () => {
        try {
          const createStart = Date.now();
          const record = await synth.createDesignedVoice(
            voiceName,
            'A calm, neutral synthetic test voice for automated API round-trip verification.',
            undefined,
            { attested: true, createdBy: 'owner' },
          );
          createdVoiceId = record.providerVoiceId;
          const createMs = Date.now() - createStart;

          const stateStart = Date.now();
          const stateBefore = await synth.getDesignedVoiceState(createdVoiceId);
          const stateMs = Date.now() - stateStart;

          const profile: VoiceProfile = {
            id: `profile_${Date.now()}`,
            name: voiceName,
            voice: createdVoiceId,
            model: 'gemini-3.8-flash-tts',
            style: '',
            enabled: true,
            designed: record,
          };
          const synthStart = Date.now();
          const audio = await synth.synthesizeVoice('مرحبا، هذا اختبار قصير.', profile);
          const synthMs = Date.now() - synthStart;

          console.info(
            `[live:google-voices] createMs=${createMs} stateBefore=${stateBefore}(${stateMs}ms) synthBytes=${audio.byteLength}(${synthMs}ms)`,
          );
          expect(stateBefore).toBe('present');
          expect(audio.byteLength).toBeGreaterThan(0);
        } finally {
          if (createdVoiceId) await cleanupVoice(synth, createdVoiceId);
        }
      });
    },
    180_000,
  );

  it.skipIf(!(LIVE && hasOpenAiCompatible))(
    'OpenAI-compatible LlmProvider performs a minimal generate round-trip',
    async () => {
      const provider = createLlmProvider({
        ...liveEnv,
        LLM_PROVIDER: 'openai-compatible',
      });
      const startedAt = Date.now();
      const result = await provider.generate(
        [{ role: 'user', parts: [{ type: 'text', text: 'Reply with the single word OK.' }] }],
        {
          model: provider.models.defaultModel,
          maxOutputTokens: 16,
          deadlineMs: 30_000,
        },
      );
      const latencyMs = Date.now() - startedAt;
      console.info(`[live:openai-compatible] pass latencyMs=${latencyMs} chars=${result.text.length}`);
      expect(result.text.trim().length).toBeGreaterThan(0);
    },
    45_000,
  );

  it.skipIf(!(LIVE && hasClaude))(
    'Claude LlmProvider performs a minimal generate round-trip',
    async () => {
      const provider = createLlmProvider({
        ...liveEnv,
        LLM_PROVIDER: 'claude',
      });
      const startedAt = Date.now();
      const result = await provider.generate(
        [{ role: 'user', parts: [{ type: 'text', text: 'Reply with the single word OK.' }] }],
        {
          model: provider.models.defaultModel,
          maxOutputTokens: 16,
          deadlineMs: 30_000,
        },
      );
      const latencyMs = Date.now() - startedAt;
      console.info(`[live:claude] pass latencyMs=${latencyMs} chars=${result.text.length}`);
      expect(result.text.trim().length).toBeGreaterThan(0);
    },
    45_000,
  );
});
