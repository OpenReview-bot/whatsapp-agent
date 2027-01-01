import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * #400 version-compat guards for @whiskeysockets/baileys ^7.3.1.
 * These read the installed dependency tree so a future bump that drops a
 * surface this repo (or an in-flight consumer PR) relies on fails here
 * instead of at runtime against a live WhatsApp session.
 */

const repoRoot = join(import.meta.dir, '..');
const baileysDir = join(repoRoot, 'node_modules', '@whiskeysockets', 'baileys');

function readBaileys(relative: string): string {
  return readFileSync(join(baileysDir, relative), 'utf8');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') out[key] = entry;
  }
  return out;
}

function readJsonRecord(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  return isRecord(parsed) ? parsed : {};
}

describe('Baileys 7.4 version compatibility (#400, #1155)', () => {
  it('pins ^7.4.0 and installs a 7.4.x build', () => {
    const pkg = readJsonRecord(join(repoRoot, 'package.json'));
    expect(stringRecord(pkg['dependencies'])['@whiskeysockets/baileys']).toBe('^7.4.0');
    const installed = readJsonRecord(join(baileysDir, 'package.json'));
    expect(String(installed['version'])).toMatch(/^7\.4\.\d+$/);
  });

  it('no longer ships music-metadata (removed upstream in 7.2.1) and the repo never imports it', () => {
    const installed = readJsonRecord(join(baileysDir, 'package.json'));
    expect(stringRecord(installed['dependencies'])['music-metadata']).toBeUndefined();
    // #270: the socket client spans whatsapp-socket.ts and its layer modules.
    const transportDir = join(repoRoot, 'src', 'transport');
    const socketFiles = readdirSync(transportDir).filter((name) => /^whatsapp-socket(-[a-z]+)?\.ts$/.test(name));
    expect(socketFiles.length).toBeGreaterThan(1);
    for (const name of socketFiles) {
      expect(readFileSync(join(transportDir, name), 'utf8')).not.toContain('music-metadata');
    }
  });

  it('keeps every event the transport subscribes to in BaileysEventMap', () => {
    const events = readBaileys(join('lib', 'Types', 'Events.d.ts'));
    for (const event of [
      'creds.update',
      'connection.update',
      'messages.update',
      'message-receipt.update',
      'messaging-history.set',
      'messages.upsert'
    ]) {
      expect(events).toContain(`'${event}'`);
    }
    expect(events).toMatch(/\bcall:\s*WACallEvent\[\]/);
  });

  it('keeps the socket methods in-flight consumer PRs build on', () => {
    const chats = readBaileys(join('lib', 'Socket', 'chats.d.ts'));
    // #605 presence, #619 onWhatsApp, #615 labels, #628 status
    expect(chats).toContain('sendPresenceUpdate');
    expect(chats).toContain('onWhatsApp');
    expect(chats).toContain('chatModify');
    expect(chats).toContain('addLabel');
    expect(chats).toContain('fetchStatus');
    const message = readBaileys(join('lib', 'Types', 'Message.d.ts'));
    // #627 edit/delete, #611 polls
    expect(message).toMatch(/edit\?:\s*WAMessageKey/);
    expect(message).toMatch(/delete:\s*WAMessageKey/);
    expect(message).toContain('poll: PollMessageOptions');
  });

  it('stores message secrets itself so poll votes decrypt without app-side secret custody (#611)', () => {
    const send = readBaileys(join('lib', 'Socket', 'messages-send.js'));
    expect(send).toContain('messageSecretStore.remember(');
    const store = readBaileys(join('lib', 'Utils', 'message-secret-store.js'));
    expect(store).toContain('getMessageSecretKeyId');
  });

  it('keeps the LID mapping surface FL-055/FL-057 identity handling relies on', () => {
    const lid = readBaileys(join('lib', 'Signal', 'lid-mapping.d.ts'));
    expect(lid).toContain('getPNForLID');
    expect(lid).toContain('getLIDForPN');
    const auth = readBaileys(join('lib', 'Types', 'Auth.d.ts'));
    expect(auth).toMatch(/registered:\s*boolean/);
    expect(auth).toMatch(/me\?:/);
  });

  it('routes media downloads through fetchAgent so the #494 egress proxy covers them', () => {
    const socketTypes = readBaileys(join('lib', 'Types', 'Socket.d.ts'));
    expect(socketTypes).toMatch(/fetchAgent\?:\s*Agent/);
    const download = readBaileys(join('lib', 'Utils', 'messages-media.js'));
    expect(download).toContain('fetchAgent');
  });

  it('drains the full offline queue upstream: batches repeat until the offline end marker (FL-057)', () => {
    const defaults = readBaileys(join('lib', 'Defaults', 'index.js'));
    const sizeMatch = defaults.match(/OFFLINE_BATCH_SIZE\s*=\s*(\d+)/);
    expect(sizeMatch).not.toBeNull();
    const batchSize = Number(sizeMatch?.[1]);
    expect(batchSize).toBeGreaterThan(0);

    const socket = readBaileys(join('lib', 'Socket', 'socket.js'));
    // Each request asks for one batch; arriving offline stanzas re-arm the
    // next request; only the CB:ib,,offline end marker stops the loop.
    expect(socket).toContain('requestOfflineBatch');
    expect(socket).toContain('noteOfflineStanza(frame)');
    expect(socket).toContain("ws.on('CB:ib,,offline'");
    expect(socket).toContain("ws.on('CB:ib,,offline_preview'");

    // Model the upstream loop: request a batch, receive up to batchSize
    // stanzas, repeat while stanzas arrive; the end marker closes the
    // catch-up. Any preview count drains completely.
    for (const previewCount of [0, 1, 99, 100, 101, 435, 5000]) {
      let remaining = previewCount;
      let drained = 0;
      let requests = 0;
      // offline_preview always triggers the first request.
      do {
        requests += 1;
        const delivered = Math.min(batchSize, remaining);
        drained += delivered;
        remaining -= delivered;
      } while (remaining > 0);
      expect(drained).toBe(previewCount);
      expect(requests).toBe(Math.max(1, Math.ceil(previewCount / batchSize)));
    }
  });
});
