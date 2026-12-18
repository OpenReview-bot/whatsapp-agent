import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

// Pairing by phone code is done on the customer's own device during setup. Owners in
// Egypt and the Gulf write numbers as 0020..., +20 ... or 010...; the form has to
// accept the international forms and say plainly what to fix in the local one.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { parsePairingPhone } = await vite.ssrLoadModule('/src/lib/pairing-phone.ts');

await test('international forms become the digits WhatsApp expects', () => {
  for (const input of ['+20 101 234 5678', '00201012345678', '0020 101-234-5678', '(+20) 1012345678', '201012345678']) {
    assert.deepEqual(parsePairingPhone(input), { digits: '201012345678', problem: null }, input);
  }
  assert.deepEqual(parsePairingPhone('00966 50 123 4567'), { digits: '966501234567', problem: null });
});

await test('a local number with a leading zero is flagged so the form can explain it', () => {
  assert.equal(parsePairingPhone('01012345678').problem, 'local_number');
  assert.equal(parsePairingPhone('050 123 4567').problem, 'local_number');
});

await test('too short, too long and non-digit input are flagged, empty input is not', () => {
  assert.equal(parsePairingPhone('').problem, 'empty');
  assert.equal(parsePairingPhone('+20 12').problem, 'too_short');
  assert.equal(parsePairingPhone('+20 1234567890123456').problem, 'too_long');
  assert.equal(parsePairingPhone('+20 10a2345678').problem, 'invalid');
  assert.deepEqual(parsePairingPhone('٠٠٢٠١٠١٢٣٤٥٦٧٨'), { digits: '201012345678', problem: null }, 'Arabic-Indic digits');
});

await test('the pairing form uses the parser and shows its message inline', () => {
  const source = readFileSync(new URL('../src/components/PairingModal.tsx', import.meta.url), 'utf8');
  assert.match(source, /parsePairingPhone\(phone\)/);
  assert.match(source, /aria-describedby="wa-pairing-phone-hint"/);
});
