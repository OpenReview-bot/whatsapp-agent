import { describe, expect, test } from 'bun:test';
import { formatTailEvent, SseParser, tailEvents } from '../src/observability/event-tail';

// #201 slice 2: the CLI tails the running agent's event stream without printing secrets.

const encoder = new TextEncoder();
const streamOf = (...chunks: string[]) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
    controller.close();
  },
});
const QR = 'data:image/png;base64,SECRETQRPAYLOAD';
const CODE = 'PAIR1234';

describe('SseParser', () => {
  test('assembles events split across chunks and skips comments', () => {
    const parser = new SseParser();
    expect(parser.push(': ping\n\nevent: new_message\nid: 7\nda')).toEqual([]);
    expect(parser.push('ta: {"chatId":"a"}\n\nevent: message_status\r\ndata: {}\r\n\r\n')).toEqual([
      { event: 'new_message', data: '{"chatId":"a"}', id: '7' },
      { event: 'message_status', data: '{}' },
    ]);
  });
});

describe('formatTailEvent', () => {
  test('prints who and which message, never the text', () => {
    const line = formatTailEvent({ event: 'new_message', id: '9', data: JSON.stringify({ chatId: 'c1', id: 'm1', isFromMe: false, text: 'private words' }) });
    expect(line).toBe('new_message chat=c1 message=m1 inbound (id 9)');
    expect(line).not.toContain('private words');
  });

  test('prints receipts and failures', () => {
    expect(formatTailEvent({ event: 'message_status', data: JSON.stringify({ chatId: 'c1', messageId: 'm1', status: 'read' }) }))
      .toBe('message_status chat=c1 message=m1 status=read');
    expect(formatTailEvent({ event: 'message_delivery_failed', data: JSON.stringify({ chatId: 'c1', messageId: 'm1' }) }))
      .toBe('message_delivery_failed chat=c1 message=m1');
  });

  test('never prints the QR payload or the pairing code', () => {
    const line = formatTailEvent({ event: 'state_change', data: JSON.stringify({ state: 'qr_ready', qrDataUrl: QR, pairingCode: CODE }) });
    expect(line).toBe('state_change state=qr_ready');
    expect(line).not.toContain('SECRETQRPAYLOAD');
    expect(line).not.toContain(CODE);
  });

  test('survives a payload that is not JSON', () => {
    expect(formatTailEvent({ event: 'new_message', data: 'not json' })).toBe('new_message inbound');
  });
});

describe('tailEvents', () => {
  test('sends the token and the resume cursor, and filters to the default events', async () => {
    const seen: RequestInit[] = [];
    const lines: string[] = [];
    const error = await tailEvents({
      address: '127.0.0.1:3000', token: 'tok', since: '41', write: (line) => lines.push(line),
      fetchImpl: async (_url, init) => {
        seen.push(init);
        return new Response(streamOf(
          'event: connected\ndata: {"timestamp":1}\n\n',
          'event: agent_thought\ndata: {"text":"x"}\n\n',
          `event: state_change\nid: 42\ndata: ${JSON.stringify({ state: 'pairing_code_ready', pairingCode: CODE })}\n\n`,
        ), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    expect(error).toBeUndefined();
    expect(seen[0]?.headers).toEqual({ accept: 'text/event-stream', authorization: 'Bearer tok', 'last-event-id': '41' });
    expect(seen[0]?.redirect).toBe('error');
    expect(lines).toEqual(['connected', 'state_change state=pairing_code_ready (id 42)']);
    expect(lines.join('\n')).not.toContain(CODE);
  });

  test('--all prints every event', async () => {
    const lines: string[] = [];
    await tailEvents({
      address: 'x', all: true, write: (line) => lines.push(line),
      fetchImpl: async () => new Response(streamOf('event: agent_thought\ndata: {}\n\n')),
    });
    expect(lines).toEqual(['agent_thought']);
  });

  test('names the fix when the agent is down or refuses the token', async () => {
    const down = await tailEvents({ address: '127.0.0.1:3000', write: () => undefined, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    expect(down).toContain('No agent answered at 127.0.0.1:3000');
    const refused = await tailEvents({ address: 'x', write: () => undefined, fetchImpl: async () => new Response('no', { status: 401 }) });
    expect(refused).toContain('AGENT_DASHBOARD_TOKEN');
  });
});
