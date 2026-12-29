import { describe, expect, it } from 'bun:test';
import { startReplyTyping, type ChatPresencePort } from '../src/agent/reply-typing';
import type { AgentMode } from '../src/domain/types';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';

const CHAT = '201000000077@s.whatsapp.net';

function recordingPort(log: string[]): ChatPresencePort {
  return { sendChatPresence: async (_chatId, state) => { log.push(state); } };
}

function manualTimers(start = 0) {
  let clock = start;
  const ticks: Array<() => void> = [];
  return {
    timers: {
      every: (fn: () => void) => { ticks.push(fn); return () => { ticks.length = 0; }; },
      now: () => clock,
    },
    advance(ms: number) { clock += ms; for (const tick of ticks.slice()) tick(); },
  };
}

function storeWithMode(mode: AgentMode | undefined) {
  return { getChat: () => (mode ? { agentMode: mode } : undefined) };
}

describe('reply typing (#986)', () => {
  it('shows typing at once, refreshes it, and clears it once', async () => {
    const log: string[] = [];
    const clock = manualTimers();
    const typing = startReplyTyping(
      { transportMode: 'baileys', whatsappClient: recordingPort(log), memoryStore: storeWithMode('autopilot') },
      { chatId: CHAT }, clock.timers,
    );
    clock.advance(8_000);
    await typing?.stop();
    await typing?.stop();
    expect(log).toEqual(['composing', 'composing', 'paused']);
  });

  it('stops on its own when a turn outlives the cap', () => {
    const log: string[] = [];
    const clock = manualTimers();
    startReplyTyping(
      { transportMode: 'baileys', whatsappClient: recordingPort(log), memoryStore: storeWithMode(undefined) },
      { chatId: CHAT }, { ...clock.timers, maxMs: 10_000 },
    );
    clock.advance(10_000);
    clock.advance(10_000);
    expect(log).toEqual(['composing', 'paused']);
  });

  it('sends nothing on Meta Cloud, in a group, or in a chat that is not on autopilot', () => {
    const log: string[] = [];
    const port = recordingPort(log);
    expect(startReplyTyping({ transportMode: 'meta-cloud', whatsappClient: port, memoryStore: storeWithMode('autopilot') }, { chatId: CHAT })).toBeUndefined();
    expect(startReplyTyping({ transportMode: 'baileys', whatsappClient: port, memoryStore: storeWithMode('autopilot') }, { chatId: '1203630@g.us' })).toBeUndefined();
    expect(startReplyTyping({ transportMode: 'baileys', whatsappClient: port, memoryStore: storeWithMode('copilot') }, { chatId: CHAT })).toBeUndefined();
    expect(startReplyTyping({ transportMode: 'baileys', whatsappClient: port, memoryStore: storeWithMode('human') }, { chatId: CHAT })).toBeUndefined();
    expect(startReplyTyping({ transportMode: 'baileys', whatsappClient: undefined, memoryStore: storeWithMode('autopilot') }, { chatId: CHAT })).toBeUndefined();
    expect(log).toEqual([]);
  });

  it('does nothing and does not throw without a live socket', async () => {
    await new WhatsAppSocketClient().sendChatPresence(CHAT, 'composing');
  });
});
