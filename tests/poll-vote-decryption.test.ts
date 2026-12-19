import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import {
  decryptPollVote,
  getAggregateVotesInPollMessage,
  messageSecretCrypto,
  proto,
  type AnyMessageContent,
  type WAMessage
} from '@whiskeysockets/baileys';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import {
  WhatsAppSocketClient,
  type WhatsAppPollVoteEvent,
  type WhatsAppSocketPort
} from '../src/transport/whatsapp-socket';
import type { ChatMessage } from '../src/domain/types';
import type { PollPayload } from '../src/domain/poll-message';

// #497: the decryption contract against real Baileys crypto. Fixtures are
// encrypted with Baileys' own addon cipher (the same AES-256-GCM + HKDF the
// WhatsApp clients use), then decrypted through the socket's fallback path
// and cross-checked against getAggregateVotesInPollMessage — the aggregation
// helper the issue names. No fabricated tallies: a wrong secret must fail.

const ME = '201000000000@s.whatsapp.net';
const CHAT = '201000000001@s.whatsapp.net';
const GROUP = '120207000000000001@g.us';
const OPTIONS = ['Red', 'Green', 'Blue'];

interface FakeCreds { registered: boolean; me: { id: string } }
const registeredCreds: FakeCreds = { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } };

function firstItem<T>(items: readonly T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error('Expected at least one item');
  return item;
}

class PollFakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'];
  readonly sentPolls: Array<{ jid: string; poll: { name: string; values: string[]; selectableCount?: number; messageSecret?: Uint8Array } }> = [];
  constructor(creds: FakeCreds) { this.authState = { creds }; }
  async sendMessage(jid: string, content: AnyMessageContent): Promise<WAMessage> {
    if ('poll' in content && content.poll) {
      this.sentPolls.push({
        jid,
        poll: {
          name: content.poll.name,
          values: [...content.poll.values],
          selectableCount: content.poll.selectableCount,
          ...(content.poll.messageSecret ? { messageSecret: new Uint8Array(content.poll.messageSecret) } : {})
        }
      });
    }
    return { key: { id: 'poll-out-1', remoteJid: jid, fromMe: true } };
  }
  async requestPairingCode(): Promise<string> { return 'code'; }
  async sendPresenceUpdate() {}
  async end() {}
}

function optionHashBytes(name: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(name).digest());
}

/** Encrypt a vote exactly like a WhatsApp client does. */
function encryptVote(input: {
  secret: Uint8Array; pollMsgId: string; creatorJid: string; voterJid: string; selected: string[];
}): { encPayload: Uint8Array; encIv: Uint8Array } {
  const plaintext = proto.Message.PollVoteMessage.encode({
    selectedOptions: input.selected.map(optionHashBytes)
  }).finish();
  const encIv = new Uint8Array(randomBytes(12));
  const encPayload = messageSecretCrypto.encryptAddon(
    plaintext, input.secret, encIv, input.pollMsgId,
    { originalSender: input.creatorJid, addonSender: input.voterJid }, 'Poll Vote'
  );
  return { encPayload, encIv };
}

function makeClient(options: {
  pollDecryptionContext?: (chatId: string, pollMessageId: string) => Promise<{ secret: Uint8Array; creatorJid: string } | null>;
} = {}) {
  const sockets: PollFakeSocket[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-poll-'));
  const received: ChatMessage[] = [];
  const votes: WhatsAppPollVoteEvent[] = [];
  const undecryptable: Array<{ chatId: string; pollMessageId: string }> = [];
  const drops: Array<{ reason: string; raw: unknown; historical: boolean; messageId?: string }> = [];
  const client = new WhatsAppSocketClient({
    sessionDir,
    onMessage: (message) => { received.push(message); },
    onPollVote: (vote) => { votes.push(vote); },
    onPollVoteUndecryptable: (event) => { undecryptable.push(event); },
    onDroppedMessage: (drop) => { drops.push(drop); },
    ...(options.pollDecryptionContext ? { pollDecryptionContext: options.pollDecryptionContext } : {}),
    socketFactory: () => {
      const sock = new PollFakeSocket(registeredCreds);
      sockets.push(sock);
      return sock;
    },
    authStateFactory: async () => ({
      state: { creds: registeredCreds, keys: { get: async () => ({}) } },
      saveCreds: async () => {}
    }),
    versionProvider: async () => ({ version: [2, 3000, 0] }),
    reconnectDelays: { baseMs: 5, maxMs: 20 }
  });
  return { client, sockets, received, votes, undecryptable, drops, cleanup: () => rmSync(sessionDir, { recursive: true, force: true }) };
}

async function started(options: Parameters<typeof makeClient>[0] = {}) {
  const ctx = makeClient(options);
  await ctx.client.start();
  const sock = ctx.sockets[0];
  if (!sock) throw new Error('Expected socket');
  await sock.ev.emit('connection.update', { connection: 'open' });
  return { ...ctx, sock };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

describe('poll send through the socket (#497)', () => {
  it('generates the message secret, passes it to Baileys, and returns it for durable storage', async () => {
    const { client, sockets, cleanup } = await started();
    try {
      const payload: PollPayload = { question: 'Pick a color', options: OPTIONS, selectableCount: 2 };
      const sent = await client.sendPoll(GROUP, payload);
      expect(sent.messageId).toBe('poll-out-1');
      expect(sent.messageSecret).toBeInstanceOf(Uint8Array);
      expect(sent.messageSecret.length).toBe(32);
      expect(sent.creatorJid).toBe(ME);
      const sock = firstItem(sockets);
      expect(sock.sentPolls).toHaveLength(1);
      const sentPoll = firstItem(sock.sentPolls);
      expect(sentPoll.poll.name).toBe('Pick a color');
      expect(sentPoll.poll.values).toEqual(OPTIONS);
      expect(sentPoll.poll.selectableCount).toBe(2);
      if (!sentPoll.poll.messageSecret) throw new Error('Expected the poll secret to reach Baileys');
      expect(Buffer.from(sentPoll.poll.messageSecret).equals(Buffer.from(sent.messageSecret))).toBe(true);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

describe('inbound poll creation (#497)', () => {
  it('renders a poll bubble with a zero-tally snapshot and registers via onPollMessage', async () => {
    const { client, sock, received, cleanup } = await started();
    try {
      await sock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{
          key: { id: 'poll-in-1', remoteJid: GROUP, fromMe: false, participant: CHAT },
          message: {
            pollCreationMessage: {
              name: 'Lunch?', options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }],
              selectableOptionsCount: 1
            },
            messageContextInfo: { messageSecret: new Uint8Array(randomBytes(32)) }
          },
          messageTimestamp: 1_700_000_000
        }]
      });
      await settle();
      const bubble = received.at(-1);
      expect(bubble?.type).toBe('poll');
      expect(bubble?.id).toBe('poll-in-1');
      expect(bubble?.text).toContain('Lunch?');
      expect(bubble?.poll?.options).toEqual(['Pizza', 'Sushi']);
      expect(bubble?.poll?.tallies.map((tally) => tally.votes)).toEqual([0, 0]);
      expect(bubble?.poll?.totalVoters).toBe(0);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('drops an invalid poll payload and never archives the message secret', async () => {
    const { client, sock, received, drops, cleanup } = await started();
    try {
      await sock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{
          key: { id: 'poll-bad-1', remoteJid: CHAT, fromMe: false },
          message: {
            pollCreationMessage: { name: 'One option only', options: [{ optionName: 'Solo' }], selectableOptionsCount: 1 },
            messageContextInfo: { messageSecret: new Uint8Array(randomBytes(32)) }
          },
          messageTimestamp: 1_700_000_000
        }]
      });
      await settle();
      expect(received).toHaveLength(0);
      const drop = drops.find((record) => record.reason === 'invalid_poll_payload');
      expect(drop).toBeDefined();
      expect(JSON.stringify(drop)).not.toContain('messageSecret');
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

describe('vote delivery (#497)', () => {
  it('surfaces Baileys-decrypted pollUpdates with the voter and timestamp', async () => {
    const { client, sock, votes, cleanup } = await started();
    try {
      await sock.ev.emit('messages.update', [{
        key: { id: 'poll-1', remoteJid: GROUP, fromMe: true },
        update: {
          pollUpdates: [{
            pollUpdateMessageKey: { id: 'vote-1', remoteJid: GROUP, fromMe: false, participant: CHAT },
            vote: { selectedOptions: [optionHashBytes('Green')] },
            senderTimestampMs: 1_700_000_100_000
          }]
        }
      }]);
      await settle();
      expect(votes).toHaveLength(1);
      expect(votes[0]).toMatchObject({
        chatId: GROUP, pollMessageId: 'poll-1', voterJid: CHAT, votedAtMs: 1_700_000_100_000
      });
      expect(firstItem(votes).selectedHashes).toHaveLength(1);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('decrypts a real encrypted vote through the fallback path', async () => {
    const secret = new Uint8Array(randomBytes(32));
    const { client, sock, votes, cleanup } = await started({
      pollDecryptionContext: async (chatId, pollMessageId) =>
        chatId === GROUP && pollMessageId === 'poll-1' ? { secret, creatorJid: ME } : null
    });
    try {
      const { encPayload, encIv } = encryptVote({
        secret, pollMsgId: 'poll-1', creatorJid: ME, voterJid: CHAT, selected: ['Red', 'Blue']
      });
      await sock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{
          key: { id: 'vote-1', remoteJid: GROUP, fromMe: false, participant: CHAT },
          message: {
            pollUpdateMessage: {
              pollCreationMessageKey: { id: 'poll-1', remoteJid: GROUP, fromMe: true },
              vote: { encPayload, encIv },
              senderTimestampMs: 1_700_000_200_000
            }
          },
          messageTimestamp: 1_700_000_200
        }]
      });
      await settle();
      expect(votes).toHaveLength(1);
      const hashes = firstItem(votes).selectedHashes.map((hash) => Buffer.from(hash).toString('hex'));
      expect(hashes).toEqual([
        Buffer.from(optionHashBytes('Red')).toString('hex'),
        Buffer.from(optionHashBytes('Blue')).toString('hex')
      ]);
      expect(votes[0]).toMatchObject({ chatId: GROUP, pollMessageId: 'poll-1', voterJid: CHAT });
    } finally {
      await client.disconnect();
      cleanup();
    }
  });

  it('reports an undecryptable vote instead of fabricating one (wrong secret)', async () => {
    const wrongSecret = new Uint8Array(randomBytes(32));
    const realSecret = new Uint8Array(randomBytes(32));
    const { client, sock, votes, undecryptable, cleanup } = await started({
      pollDecryptionContext: async () => ({ secret: wrongSecret, creatorJid: ME })
    });
    try {
      const { encPayload, encIv } = encryptVote({
        secret: realSecret, pollMsgId: 'poll-1', creatorJid: ME, voterJid: CHAT, selected: ['Red']
      });
      await sock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{
          key: { id: 'vote-1', remoteJid: GROUP, fromMe: false, participant: CHAT },
          message: {
            pollUpdateMessage: {
              pollCreationMessageKey: { id: 'poll-1', remoteJid: GROUP, fromMe: true },
              vote: { encPayload, encIv },
              senderTimestampMs: 1_700_000_200_000
            }
          },
          messageTimestamp: 1_700_000_200
        }]
      });
      await settle();
      expect(votes).toHaveLength(0);
      expect(undecryptable).toEqual([{ chatId: GROUP, pollMessageId: 'poll-1' }]);
    } finally {
      await client.disconnect();
      cleanup();
    }
  });
});

describe('aggregation parity with Baileys (#497)', () => {
  it('getAggregateVotesInPollMessage tallies the same hashes our mapping accepts', () => {
    const secret = new Uint8Array(randomBytes(32));
    const voterA = CHAT;
    const voterB = '201000000002@s.whatsapp.net';
    const creationMessage: proto.IMessage = {
      pollCreationMessage: {
        name: 'Pick a color',
        options: OPTIONS.map((optionName) => ({ optionName })),
        selectableOptionsCount: 2
      },
      messageContextInfo: { messageSecret: secret }
    };
    // Baileys aggregates *decrypted* votes against the creation content —
    // the same decrypt-then-aggregate pipeline the socket now feeds.
    const voteUpdate = (voterJid: string, selected: string[], at: number) => {
      const { encPayload, encIv } = encryptVote({
        secret, pollMsgId: 'poll-1', creatorJid: ME, voterJid, selected
      });
      const decrypted = decryptPollVote(
        { encPayload, encIv },
        { pollCreatorJid: ME, pollMsgId: 'poll-1', pollEncKey: secret, voterJid }
      );
      // Baileys' aggregator compares Buffer string forms; normalize like its
      // own receive path does.
      const vote = { selectedOptions: (decrypted.selectedOptions ?? []).map((hash) => Buffer.from(hash)) };
      return {
        pollUpdateMessageKey: { id: `vote-${at}`, remoteJid: GROUP, fromMe: false, participant: voterJid },
        vote,
        senderTimestampMs: at
      };
    };
    const aggregate = getAggregateVotesInPollMessage({
      message: creationMessage,
      pollUpdates: [
        voteUpdate(voterA, ['Red'], 1000),
        voteUpdate(voterB, ['Red', 'Green'], 2000),
        voteUpdate(voterA, ['Blue'], 3000) // changed vote: Baileys appends, our store replaces
      ]
    }, ME);
    const byName = new Map(aggregate.map((entry) => [entry.name, entry.voters.length]));
    // Baileys' helper appends every decrypted vote (Red: voterA + voterB);
    // our durable store applies latest-vote-wins on top (poll-store tests).
    expect(byName.get('Red')).toBe(2);
    expect(byName.get('Green')).toBe(1);
    expect(byName.get('Blue')).toBe(1);
  });
});
