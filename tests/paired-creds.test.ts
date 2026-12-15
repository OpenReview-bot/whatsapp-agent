import { describe, expect, it } from 'bun:test';
import { isPairedCreds } from '../src/transport/paired-creds';

describe('isPairedCreds', () => {
  it('accepts phone-code pairings (registered=true)', () => {
    expect(isPairedCreds({ registered: true, me: { id: '201000000000:5@s.whatsapp.net' } })).toBe(true);
  });

  it('accepts QR pairings, which leave registered=false but save me.id', () => {
    expect(isPairedCreds({ registered: false, me: { id: '201000000000:5@s.whatsapp.net' } })).toBe(true);
  });

  it('rejects fresh, unpaired credentials', () => {
    expect(isPairedCreds({ registered: false })).toBe(false);
    expect(isPairedCreds({ registered: false, me: null })).toBe(false);
    expect(isPairedCreds({ registered: false, me: { id: '  ' } })).toBe(false);
    expect(isPairedCreds({})).toBe(false);
  });

  it('rejects non-object input', () => {
    expect(isPairedCreds(undefined)).toBe(false);
    expect(isPairedCreds(null)).toBe(false);
    expect(isPairedCreds('paired')).toBe(false);
  });
});
