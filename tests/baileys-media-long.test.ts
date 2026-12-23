import { describe, expect, it } from 'bun:test';
import { proto } from '@whiskeysockets/baileys';
import { extractBaileysMediaDescriptor, sanitizeBaileysRawMessage } from '../src/transport/baileys-media';

/**
 * #810 review: protobuf uint64 values arrive as Long objects whose low word is a signed int32.
 * A file of 2 GiB or more has a negative low word, which must still read as an unsigned size.
 */
const TWO_GIB = 2 ** 31;
const longOf = (value: number) => ({ low: value | 0, high: Math.floor(value / 4_294_967_296), unsigned: true });
/** Round-trips through the protobuf codec, so the size arrives exactly as Baileys hands it over. */
const decoded = (message: proto.IMessage): proto.IMessage => proto.Message.decode(proto.Message.encode(message).finish());

describe('Baileys Long values', () => {
  it('reads a 2 GiB media file length as a positive size', () => {
    const descriptor = extractBaileysMediaDescriptor(decoded({
      documentMessage: { directPath: '/d', mediaKey: new Uint8Array([1]), fileLength: TWO_GIB },
    }));
    expect(descriptor?.sizeBytes).toBe(TWO_GIB);
  });

  it('reads sizes above 4 GiB from both words', () => {
    const size = 5 * 2 ** 30 + 7;
    const descriptor = extractBaileysMediaDescriptor(decoded({
      videoMessage: { directPath: '/v', mediaKey: new Uint8Array([1]), fileLength: size },
    }));
    expect(descriptor?.sizeBytes).toBe(size);
  });

  it('flattens a large Long in the archive copy to its unsigned value', () => {
    expect(sanitizeBaileysRawMessage({ fileLength: longOf(TWO_GIB) })).toEqual({ fileLength: TWO_GIB });
  });

  it('keeps small values unchanged', () => {
    expect(sanitizeBaileysRawMessage({ messageTimestamp: { low: 1_700_000_000, high: 0, unsigned: true } }))
      .toEqual({ messageTimestamp: 1_700_000_000 });
  });
});
