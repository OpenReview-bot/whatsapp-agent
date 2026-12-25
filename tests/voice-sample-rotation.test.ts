import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { VoiceSampleStore } from '../src/ai/voice-sample-store';
import { rotateVoiceSampleKey } from '../src/ai/voice-sample-rotation';
import { ownerHash } from '../src/ai/voice-sample-format';

// #718: re-encrypting retained voice samples under a new key.

function wav(seconds: number): Buffer {
  const byteRate = 24000 * 2;
  const dataBytes = Math.floor(seconds * byteRate);
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24000, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

const samples = { sourceAudio: wav(30), consentAudio: wav(10) };
const NOW = new Date('2026-12-25T00:00:00.000Z');
const LATER = '2027-01-25T00:00:00.000Z';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function storeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'voice-rotate-'));
  dirs.push(dir);
  return dir;
}

describe('voice-sample key rotation (#718)', () => {
  it('re-encrypts every live entry so the new key reads it and the old key does not', () => {
    const directory = storeDir();
    const previousKey = randomBytes(32);
    const nextKey = randomBytes(32);
    const before = new VoiceSampleStore({ directory, key: previousKey });
    before.put('owner-a', 'voice_one', samples, LATER, NOW);
    before.put('owner-b', 'voice_two', samples, LATER, NOW);

    const dryRun = rotateVoiceSampleKey({ directory, previousKey, nextKey, dryRun: true, now: NOW });
    expect(dryRun).toEqual({ rotated: 2, alreadyCurrent: 0, expiredPurged: 0, unreadable: [] });
    expect(new VoiceSampleStore({ directory, key: previousKey }).get('owner-a', 'voice_one', NOW).samples).toEqual(samples);

    expect(rotateVoiceSampleKey({ directory, previousKey, nextKey, now: NOW })).toEqual({ rotated: 2, alreadyCurrent: 0, expiredPurged: 0, unreadable: [] });
    const after = new VoiceSampleStore({ directory, key: nextKey });
    expect(after.get('owner-a', 'voice_one', NOW).samples).toEqual(samples);
    expect(after.get('owner-b', 'voice_two', NOW).samples).toEqual(samples);
    expect(() => new VoiceSampleStore({ directory, key: previousKey }).get('owner-a', 'voice_one', NOW)).toThrow('could not be decrypted');
    // No temporary files are left behind.
    expect(readdirSync(join(directory, ownerHash('owner-a')))).toEqual(['voice_one.json']);

    // Running again after an interruption changes nothing.
    expect(rotateVoiceSampleKey({ directory, previousKey, nextKey, now: NOW })).toEqual({ rotated: 0, alreadyCurrent: 2, expiredPurged: 0, unreadable: [] });
  });

  it('purges expired entries and leaves entries neither key opens untouched', () => {
    const directory = storeDir();
    const previousKey = randomBytes(32);
    const nextKey = randomBytes(32);
    new VoiceSampleStore({ directory, key: previousKey }).put('owner-a', 'voice_old', samples, '2026-12-26T00:00:00.000Z', NOW);
    new VoiceSampleStore({ directory, key: randomBytes(32) }).put('owner-a', 'voice_lost', samples, LATER, NOW);
    const lostPath = join(directory, ownerHash('owner-a'), 'voice_lost.json');
    const lostBefore = readFileSync(lostPath, 'utf8');
    writeFileSync(join(directory, ownerHash('owner-a'), 'voice_broken.json'), '{not json', { mode: 0o600 });

    const result = rotateVoiceSampleKey({ directory, previousKey, nextKey, now: new Date('2026-12-27T00:00:00.000Z') });
    expect(result).toEqual({
      rotated: 0,
      alreadyCurrent: 0,
      expiredPurged: 1,
      unreadable: [
        { entry: join(ownerHash('owner-a'), 'voice_broken.json'), reason: 'not a voice-sample entry for this path' },
        { entry: join(ownerHash('owner-a'), 'voice_lost.json'), reason: expect.any(String) },
      ],
    });
    expect(readFileSync(lostPath, 'utf8')).toBe(lostBefore);
    expect(readdirSync(join(directory, ownerHash('owner-a'))).toSorted()).toEqual(['voice_broken.json', 'voice_lost.json']);
  });

  it('refuses keys of the wrong size or the same key twice, and treats a missing store as empty', () => {
    const key = randomBytes(32);
    expect(() => rotateVoiceSampleKey({ directory: storeDir(), previousKey: key, nextKey: key })).toThrow('the same');
    expect(() => rotateVoiceSampleKey({ directory: storeDir(), previousKey: randomBytes(16), nextKey: key })).toThrow('32 bytes');
    expect(rotateVoiceSampleKey({ directory: join(storeDir(), 'missing'), previousKey: randomBytes(32), nextKey: key }))
      .toEqual({ rotated: 0, alreadyCurrent: 0, expiredPurged: 0, unreadable: [] });
  });
});
