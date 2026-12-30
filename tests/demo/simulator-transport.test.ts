import { test, expect } from 'bun:test';
import {
  createDemoSimulator,
  createDemoStubReplies,
  DemoTransportBlockedError,
} from '../../src/demo/simulator-transport';

async function blockedBy(promise: Promise<unknown>): Promise<DemoTransportBlockedError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DemoTransportBlockedError) return error;
    throw error;
  }
  throw new Error('expected demo transport to block the action');
}

test('simulator send and pairing always throw the demo block', async () => {
  const socket = createDemoSimulator().socketFactory();
  const send = await blockedBy(socket.sendMessage('12025550123@s.whatsapp.net', { text: 'hi' }));
  expect(send.message).toContain('blocked');
  const pairing = await blockedBy(socket.requestPairingCode('12025550123'));
  expect(pairing.message).toContain('blocked');
  await socket.sendPresenceUpdate('available');
});

test('inbound injection reaches listeners deterministically', async () => {
  const simulator = createDemoSimulator();
  const seen: string[] = [];
  simulator.events.on('messages.upsert', (payload) => {
    for (const message of payload.messages) seen.push(message.key.id ?? '');
  });
  await simulator.injectInboundText({
    id: 'demo-1',
    remoteJid: '12025550123@s.whatsapp.net',
    pushName: 'Demo Customer',
    text: 'Hello, is the order ready?',
    timestampSeconds: 1_700_000_000,
  });
  expect(seen).toEqual(['demo-1']);
});

test('stub replies are byte-identical per scenario and fail closed when unknown', () => {
  const stub = createDemoStubReplies({ greeting: 'أهلًا بيك، أقدر أساعدك إزاي؟' });
  expect(stub.replyFor('greeting')).toEqual({ text: 'أهلًا بيك، أقدر أساعدك إزاي؟', draftOnly: false });
  expect(stub.replyFor('greeting').text).toBe(stub.replyFor('greeting').text);
  const unknown = stub.replyFor('no-such-scenario');
  expect(unknown.draftOnly).toBe(true);
  expect(unknown.text).toContain('demo draft');
});
