import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeWaveform,
  oggPageCrc,
  parseOggOpus,
  OggOpusParseError,
} from '../src/media/ogg-opus';
import { AudioPrepService, FfmpegUnavailableError } from '../src/media/audio-prep';
import {
  admitMedia,
  MediaRefusalError,
  prepareMediaForSend,
  resolveMediaPath,
  sniffMedia,
  writeOutboxFile,
} from '../src/media/media-store';

function oggPage(payload: Buffer, granule: bigint, options: { serial?: number; sequence?: number; headerType?: number; corruptCrc?: boolean } = {}): Buffer {
  const segments: number[] = [];
  let remaining = payload.length;
  while (remaining >= 255) {
    segments.push(255);
    remaining -= 255;
  }
  segments.push(remaining);
  const header = Buffer.alloc(27 + segments.length);
  header.write('OggS', 0, 'latin1');
  header[4] = 0;
  header[5] = options.headerType ?? 0;
  header.writeBigInt64LE(granule, 6);
  header.writeUInt32LE(options.serial ?? 7, 14);
  header.writeUInt32LE(options.sequence ?? 0, 18);
  header[26] = segments.length;
  segments.forEach((segment, index) => {
    header[27 + index] = segment;
  });
  const page = Buffer.concat([header, payload]);
  const crc = oggPageCrc(page) ^ (options.corruptCrc ? 1 : 0);
  page.writeUInt32LE(crc >>> 0, 22);
  return page;
}

function opusHead(preSkip = 312, channels = 1, sampleRate = 48000): Buffer {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1;
  head[9] = channels;
  head.writeUInt16LE(preSkip, 10);
  head.writeUInt32LE(sampleRate, 12);
  return head;
}

function oggFixture(durationSeconds: number, preSkip = 312): Buffer {
  const granule = BigInt(Math.round(durationSeconds * 48000)) + BigInt(preSkip);
  return Buffer.concat([
    oggPage(opusHead(preSkip), 0n, { headerType: 2, sequence: 0 }),
    oggPage(Buffer.alloc(40, 1), granule, { sequence: 1 }),
    oggPage(Buffer.alloc(10, 2), granule, { headerType: 4, sequence: 2 }),
  ]);
}

const oggCodeOf = (bytes: Uint8Array): string => {
  try {
    parseOggOpus(bytes);
    return 'ok';
  } catch (error) {
    return error instanceof OggOpusParseError ? error.code : 'other';
  }
};

const refusalCodeOf = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
    return 'ok';
  } catch (error) {
    return error instanceof MediaRefusalError ? error.code : `other:${String(error)}`;
  }
};

describe('Ogg Opus parser (#584)', () => {
  it('computes exact durations honoring pre-skip', () => {
    expect(parseOggOpus(oggFixture(1)).durationSeconds).toBeCloseTo(1, 6);
    expect(parseOggOpus(oggFixture(37)).durationSeconds).toBeCloseTo(37, 6);
    expect(parseOggOpus(oggFixture(37)).wireSeconds).toBe(37);
    const long = parseOggOpus(oggFixture(400));
    expect(long.durationSeconds).toBeCloseTo(400, 6);
    expect(long.wireSeconds).toBe(300);
    expect(long.clamped).toBe(true);
  });

  it('ignores -1 granule pages and uses the last real granule', () => {
    const fixture = Buffer.concat([
      oggPage(opusHead(), 0n, { headerType: 2, sequence: 0 }),
      oggPage(Buffer.alloc(20, 1), -1n, { sequence: 1 }),
      oggPage(Buffer.alloc(20, 1), BigInt(2 * 48000 + 312), { sequence: 2 }),
    ]);
    expect(parseOggOpus(fixture).durationSeconds).toBeCloseTo(2, 6);
  });

  it('refuses malformed input with typed errors', () => {
    expect(oggCodeOf(Buffer.from('not an ogg file at all, plain text'))).toBe('not_ogg');
    expect(oggCodeOf(oggFixture(1).subarray(0, 40))).toBe('truncated_page');
    expect(oggCodeOf(Buffer.concat([oggPage(opusHead(), 0n, { corruptCrc: true })]))).toBe('bad_crc');
    expect(oggCodeOf(oggPage(Buffer.from('OpusTagsxxxx'), 0n))).toBe('missing_opus_head');
    expect(oggCodeOf(Buffer.concat([oggPage(opusHead(), 0n), oggPage(Buffer.alloc(4), 100n, { serial: 99 })]))).toBe('multiple_streams');
    expect(oggCodeOf(oggPage(opusHead(312, 0), 0n))).toBe('malformed_opus_head');
  });
});

describe('waveform computation (#584)', () => {
  it('orders loud and quiet segments and keeps 64 buckets', () => {
    const samples = new Float32Array(6400);
    for (let i = 0; i < 3200; i++) samples[i] = 0.9 * Math.sin(i / 10);
    for (let i = 3200; i < 6400; i++) samples[i] = 0.05 * Math.sin(i / 10);
    const waveform = computeWaveform(samples);
    expect(waveform.length).toBe(64);
    expect(Math.max(...waveform.slice(0, 32))).toBeGreaterThan(80);
    expect(Math.max(...waveform.slice(32))).toBeLessThan(20);
  });

  it('silence yields near-zero buckets, never a placeholder', () => {
    const waveform = computeWaveform(new Float32Array(6400));
    expect([...waveform].every((value) => value === 0)).toBe(true);
  });
});

describe('audio prep (#584)', () => {
  it('passes Opus through with duration and a real waveform from decoded PCM', async () => {
    const pcm = Buffer.alloc(3200);
    for (let i = 0; i < 1600; i++) pcm.writeInt16LE(i < 800 ? 20000 : 100, i * 2);
    const prep = new AudioPrepService({
      runner: async (args) => {
        expect(args).toContain('s16le');
        return { exitCode: 0, stdout: pcm };
      },
    });
    const prepared = await prep.prepareVoiceNote(oggFixture(3));
    expect(prepared.transcoded).toBe(false);
    expect(prepared.seconds).toBe(3);
    expect(prepared.waveformPresent).toBe(true);
    expect(prepared.waveform?.length).toBe(64);
  });

  it('transcodes non-Opus audio through the voip profile', async () => {
    const calls: string[][] = [];
    const prep = new AudioPrepService({
      runner: async (args) => {
        calls.push(args);
        if (args.includes('libopus')) return { exitCode: 0, stdout: oggFixture(2) };
        return { exitCode: 0, stdout: Buffer.alloc(320) };
      },
    });
    const prepared = await prep.prepareVoiceNote(Buffer.from('ID3-fake-mp3'));
    expect(prepared.transcoded).toBe(true);
    expect(prepared.seconds).toBe(2);
    expect(calls[0]).toContain('voip');
  });

  it('ffmpeg absence is a typed refusal naming the file alternative', async () => {
    const prep = new AudioPrepService({
      runner: async () => {
        throw new FfmpegUnavailableError();
      },
    });
    const error = await prep.prepareVoiceNote(Buffer.from('ID3-fake')).then(() => undefined, (caught: unknown) => caught);
    expect(error instanceof FfmpegUnavailableError).toBe(true);
    if (!(error instanceof Error)) throw new Error('expected an Error');
    expect(error.message).toContain('whatsapp_send_file');
  });

  it('undecodable waveform degrades to duration-only, never a fake waveform', async () => {
    const prep = new AudioPrepService({
      runner: async () => ({ exitCode: 1, stdout: Buffer.alloc(0) }),
    });
    const prepared = await prep.prepareVoiceNote(oggFixture(5));
    expect(prepared.seconds).toBe(5);
    expect(prepared.waveformPresent).toBe(false);
    expect(prepared.waveform).toBeUndefined();
  });
});

describe('allowlisted media store (#584)', () => {
  const dirs: string[] = [];
  const makeRoot = () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-media-store-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('admits a sniffed PDF inside the root with a hash', async () => {
    const root = makeRoot();
    writeFileSync(join(root, 'price-list.pdf'), Buffer.from('%PDF-1.7 fake body'));
    const descriptor = await admitMedia('price-list.pdf', [root]);
    expect(descriptor.kind).toBe('document');
    expect(descriptor.mimetype).toBe('application/pdf');
    expect(descriptor.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses traversal, absolute paths, and symlink escapes', async () => {
    const root = makeRoot();
    const outside = makeRoot();
    writeFileSync(join(outside, 'secret.pdf'), Buffer.from('%PDF-1.7 secret'));
    symlinkSync(join(outside, 'secret.pdf'), join(root, 'linked.pdf'));
    expect(await refusalCodeOf(admitMedia('../secret.pdf', [root]))).toBe('invalid_ref');
    expect(await refusalCodeOf(admitMedia('/etc/passwd', [root]))).toBe('invalid_ref');
    expect(await refusalCodeOf(admitMedia('linked.pdf', [root]))).toBe('escapes_root');
    expect(await refusalCodeOf(resolveMediaPath('missing.pdf', [root]))).toBe('not_found');
  });

  it('refuses unsupported content and oversize images by sniffed kind', async () => {
    const root = makeRoot();
    writeFileSync(join(root, 'tool.exe'), Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
    expect(await refusalCodeOf(admitMedia('tool.exe', [root]))).toBe('unsupported_type');
    const bigImage = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(5 * 1024 * 1024, 1)]);
    writeFileSync(join(root, 'big.png'), bigImage);
    expect(await refusalCodeOf(admitMedia('big.png', [root]))).toBe('too_large');
  });

  it('voice admission requires audio and dispatch proves the admitted hash', async () => {
    const root = makeRoot();
    writeFileSync(join(root, 'note.ogg'), oggFixture(4));
    writeFileSync(join(root, 'doc.pdf'), Buffer.from('%PDF-1.7 x'));
    expect(await refusalCodeOf(admitMedia('doc.pdf', [root], { forVoice: true }))).toBe('unsupported_type');
    const descriptor = await admitMedia('note.ogg', [root], { forVoice: true });
    expect(descriptor.kind).toBe('voice');
    const prep = new AudioPrepService({ runner: async () => ({ exitCode: 0, stdout: Buffer.alloc(640) }) });
    const prepared = await prepareMediaForSend(descriptor, [root], prep);
    expect(prepared.seconds).toBe(4);
    writeFileSync(join(root, 'note.ogg'), oggFixture(9));
    expect(await refusalCodeOf(prepareMediaForSend(descriptor, [root], prep))).toBe('hash_mismatch');
  });

  it('outbox writes are name-safe, sniffed, and collision-free', async () => {
    const root = makeRoot();
    const first = await writeOutboxFile(root, 'list.pdf', Buffer.from('%PDF-1.7 a'));
    const second = await writeOutboxFile(root, 'list.pdf', Buffer.from('%PDF-1.7 b'));
    expect(first.ref).toBe('list.pdf');
    expect(second.ref).toBe('list-1.pdf');
    // Atomic no-overwrite publish: the first file's bytes survive the second write.
    expect(readFileSync(join(root, 'list.pdf'), 'utf8')).toBe('%PDF-1.7 a');
    expect(readFileSync(join(root, 'list-1.pdf'), 'utf8')).toBe('%PDF-1.7 b');
    expect(await refusalCodeOf(writeOutboxFile(root, '../evil.pdf', Buffer.from('%PDF-1.7')))).toBe('invalid_name');
    expect(await refusalCodeOf(writeOutboxFile(root, 'evil.exe', Buffer.from([0x4d, 0x5a])))).toBe('unsupported_type');
  });

  it('sniffs containers by content, not extension alone', () => {
    expect(sniffMedia(Buffer.from('%PDF-1.4'), 'renamed.txt')?.mimetype).toBe('application/pdf');
    expect(sniffMedia(Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'sheet.xlsx')?.mimetype).toContain('spreadsheetml');
    expect(sniffMedia(Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'mystery.bin')).toBeUndefined();
    expect(sniffMedia(Buffer.from('plain text'), 'notes.txt')?.kind).toBe('document');
  });
});
