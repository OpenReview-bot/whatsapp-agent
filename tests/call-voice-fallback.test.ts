import { describe, expect, it } from 'bun:test';
import type { NormalizedCallEvent } from '../src/transport/call-events';
import { CallHandler, type CallFallbackMode } from '../src/agent/call-handler';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { ChatMessage } from '../src/domain/types';

// #1057: a missed or auto-rejected call can get a voice note in the persona voice in place of, or
// ahead of, the #500 fallback text. Text stays the default; a voice note that cannot be made falls
// back to the text, and the ledger still sends each at most once per call.

const CHAT = '201000000001@s.whatsapp.net';
const T0 = 1_700_000_000_000;
const TEXT = 'بنرد على الرسايل هنا، ابعتلنا رسالتك';
const SPOKEN = 'أهلاً بيك، ده المساعد الآلي. ابعتلنا فويس نوت أو رسالة بطلبك وهنرد عليك.';

function callEvent(partial: Partial<NormalizedCallEvent> = {}): NormalizedCallEvent {
  return { callId: 'call-1', chatId: CHAT, callFrom: CHAT, isVideo: false, isGroup: false, status: 'offer', timestamp: T0, offline: false, ...partial };
}

function harness(options: { mode?: CallFallbackMode; voiceText?: string; ttsFails?: boolean; noVoiceAdapter?: boolean } = {}) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  const sentTexts: string[] = [];
  const spoken: string[] = [];
  let voiceSends = 0;
  const voiceIntentIds: string[] = [];
  const sendIntents = new SendIntentService({
    memoryStore,
    sendText: async (_chatId, text) => { sentTexts.push(text); return { messageId: `text-${sentTexts.length}` }; },
    prepareVoice: async (text) => {
      if (options.ttsFails) throw new Error('tts unavailable');
      spoken.push(text);
      return Buffer.from('OggS');
    },
    sendVoice: async () => { voiceSends += 1; return { messageId: `voice-${voiceSends}` }; },
  });
  const handler = new CallHandler({
    callLog: memoryStore.getCallLogStore(),
    settings: () => ({
      autoReject: true,
      fallbackText: TEXT,
      fallbackCooldownMinutes: 60,
      ...(options.mode ? { fallbackMode: options.mode } : {}),
      ...(options.voiceText !== undefined ? { fallbackVoiceText: options.voiceText } : {}),
    }),
    policyRevision: () => 1,
    rejectCall: async () => {},
    sendFallbackText: (input) => sendIntents.sendText(input),
    ...(options.noVoiceAdapter ? {} : {
      sendFallbackVoice: async (input) => {
        const result = await sendIntents.sendVoice(input);
        voiceIntentIds.push(result.intent.id);
        return result;
      },
    }),
    withdrawFallbackVoice: (intentId) => memoryStore.getSendLedger().supersede(intentId, 'call_voice_fallback_text') !== undefined,
    sendFailureReason: (intentId) => memoryStore.getSendLedger().getEvents(intentId).at(-1)?.reason,
    timeline: {
      save: (message: ChatMessage) => memoryStore.addCallTimelineMessage(message),
      updateText: (chatId, messageId, text) => memoryStore.updateCallTimelineText(chatId, messageId, text),
    },
    publish: () => {},
    now: () => T0,
  });
  const record = () => memoryStore.getCallLogStore().get('call-1');
  const intentKind = (id: string | undefined) => (id ? memoryStore.getSendLedger().getIntent(id)?.actionKind : undefined);
  const withdrawn = () => voiceIntentIds.map((id) => memoryStore.getSendLedger().getIntent(id)?.state);
  return { handler, withdrawn, sentTexts, spoken, voiceSends: () => voiceSends, record, intentKind };
}

describe('voice-note call fallback (#1057)', () => {
  it('keeps the #500 text fallback when no mode is set', async () => {
    const h = harness();
    await h.handler.handle(callEvent());
    expect(h.sentTexts).toEqual([TEXT]);
    expect(h.voiceSends()).toBe(0);
    expect(h.record()?.fallbackOutcome).toBe('sent');
    expect(h.intentKind(h.record()?.fallbackIntentId)).toBe('text');
  });

  it('voice mode sends exactly one voice note with the voice wording and no text', async () => {
    const h = harness({ mode: 'voice', voiceText: SPOKEN });
    await h.handler.handle(callEvent());
    await h.handler.handle(callEvent({ status: 'reject', timestamp: T0 + 2_000 }));
    await h.handler.handle(callEvent({ status: 'terminate', timestamp: T0 + 3_000 }));
    expect(h.spoken).toEqual([SPOKEN]);
    expect(h.voiceSends()).toBe(1);
    expect(h.sentTexts).toEqual([]);
    expect(h.record()?.fallbackOutcome).toBe('sent');
    expect(h.intentKind(h.record()?.fallbackIntentId)).toBe('voice');
  });

  it('voice mode speaks the fallback text when no voice wording is set', async () => {
    const h = harness({ mode: 'voice', voiceText: '  ' });
    await h.handler.handle(callEvent());
    expect(h.spoken).toEqual([TEXT]);
  });

  it('voice+text sends the voice note, then the text once', async () => {
    const h = harness({ mode: 'voice+text', voiceText: SPOKEN });
    await h.handler.handle(callEvent());
    await h.handler.handle(callEvent({ status: 'reject', timestamp: T0 + 2_000 }));
    expect(h.voiceSends()).toBe(1);
    expect(h.sentTexts).toEqual([TEXT]);
    expect(h.intentKind(h.record()?.fallbackIntentId)).toBe('voice');
    expect(h.record()?.fallbackReason).toBeUndefined();
  });

  it('a voice note that cannot be made falls back to the text and records why', async () => {
    const h = harness({ mode: 'voice', voiceText: SPOKEN, ttsFails: true });
    await h.handler.handle(callEvent());
    await h.handler.handle(callEvent({ status: 'terminate', timestamp: T0 + 3_000 }));
    expect(h.voiceSends()).toBe(0);
    expect(h.sentTexts).toEqual([TEXT]);
    expect(h.record()?.fallbackOutcome).toBe('sent');
    expect(h.record()?.fallbackReason).toBe('voice_failed');
    expect(h.intentKind(h.record()?.fallbackIntentId)).toBe('text');
    // The unprepared voice note is withdrawn, so the ledger's retry can never send it after the text.
    expect(h.withdrawn()).toEqual(['superseded']);
  });

  it('without a voice adapter the text goes out and the log says the voice was unavailable', async () => {
    const h = harness({ mode: 'voice', noVoiceAdapter: true });
    await h.handler.handle(callEvent());
    expect(h.sentTexts).toEqual([TEXT]);
    expect(h.record()?.fallbackReason).toBe('voice_unavailable');
  });

  it('a group call gets no voice note either', async () => {
    const h = harness({ mode: 'voice+text', voiceText: SPOKEN });
    await h.handler.handle(callEvent({ isGroup: true, chatId: '120207000000000000@g.us' }));
    expect(h.voiceSends()).toBe(0);
    expect(h.sentTexts).toEqual([]);
    expect(h.record()?.fallbackReason).toBe('group_call');
  });
});
