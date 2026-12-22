import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ExecutiveRoomPanel } = await vite.ssrLoadModule('/src/components/team-coordinator/ExecutiveRoomPanel.tsx');
const { MemoryLibraryPanel } = await vite.ssrLoadModule('/src/components/team-coordinator/MemoryLibraryPanel.tsx');
const { parseContract, parseContractHistory, contractFormOf, validateContractForm } = await vite.ssrLoadModule('/src/components/team-coordinator/contract-form.ts');

function render(Component, props, language = 'en') {
  return renderToStaticMarkup(createElement(LocaleProvider, { initial: language }, createElement(Component, props)));
}

await test('ExecutiveRoomPanel renders room health, membership epoch, and RTL support (TC25)', () => {
  const en = render(ExecutiveRoomPanel, {
    roomId: '120363000000000001@g.us',
    status: 'verified',
    bindingRevision: 1,
    membershipEpoch: 2,
    onReverify: async () => {},
    onRevoke: async () => {},
  }, 'en');
  const ar = render(ExecutiveRoomPanel, {
    roomId: '120363000000000001@g.us',
    status: 'verified',
    bindingRevision: 1,
    membershipEpoch: 2,
    onReverify: async () => {},
    onRevoke: async () => {},
  }, 'ar');
  assert.match(en, /dir="ltr"/);
  assert.match(ar, /dir="rtl"/);
  assert.match(en, /verified/i);
  assert.match(en, /Reverify/i);
  assert.match(ar, /غرفة القيادة التنفيذية/);
});

await test('MemoryLibraryPanel renders scoped attributed memory records with revoke action (TC25)', () => {
  const markup = render(MemoryLibraryPanel, {
    memories: [{
      memoryId: '20000000-0000-4000-8000-000000000009',
      kind: 'owner_rule',
      normalizedKey: 'pricing.review',
      content: 'Finance must review pricing before delivery',
      revision: 1,
      status: 'active',
    }],
    onRevoke: async () => {},
  });
  assert.match(markup, /Finance must review pricing before delivery/);
  assert.match(markup, /Revoke/i);
});

await test('#304 the CEO panel keeps the whole contract instead of dropping it', () => {
  const stored = {
    deliverable: 'final deck PDF in the shared folder',
    doneWhen: ['all 12 slides filled', 'numbers match finance'],
    dueAt: 1900000020000,
    authority: 'needs_ceo_approval',
    scopeNotes: 'budget up to 5,000 EGP',
    checkInEveryMinutes: 90,
    verifier: { rosterMemberId: 'member-1' },
    criticality: 'high',
    revision: 3,
  };
  assert.deepEqual(parseContract(stored), stored);
  // A partial contract reads as absent, mirroring the store.
  assert.equal(parseContract({ ...stored, doneWhen: [] }), null);
  assert.equal(parseContract({ ...stored, verifier: 'nobody' }), null);
  assert.equal(parseContract(null), null);

  const form = contractFormOf(stored);
  // A roster-member verifier cannot settle yet; the editor shows the CEO, who does settle.
  assert.equal(form.verifier, 'ceo');
  assert.deepEqual(form.doneWhen, ['all 12 slides filled', 'numbers match finance', '']);
  const checked = validateContractForm(form);
  assert.equal(checked.ok, true);
  assert.equal(checked.contract.dueAt, 1900000020000);
  assert.equal(checked.contract.verifier, 'ceo');

  assert.equal(validateContractForm({ ...form, deliverable: ' ' }).ok, false);
  assert.equal(validateContractForm({ ...form, doneWhen: ['', '', ''] }).ok, false);
  assert.equal(validateContractForm({ ...form, checkInEveryMinutes: '4' }).ok, false);
  assert.equal(validateContractForm({ ...form, checkInEveryMinutes: '' }).contract.checkInEveryMinutes, null);
});

await test('#304 saving another field keeps the stored deadline exactly (seconds and offset)', () => {
  const stored = {
    deliverable: 'deck', doneWhen: ['done'], dueAt: 1900000012345, authority: 'report_only',
    scopeNotes: null, checkInEveryMinutes: null, verifier: 'ceo', criticality: 'normal', revision: 2,
  };
  const form = contractFormOf(stored);
  const checked = validateContractForm({ ...form, deliverable: 'deck v2' });
  assert.equal(checked.ok, true);
  assert.equal(checked.contract.dueAt, 1900000012345);
  // Changing the field parses the new wall time instead.
  const moved = validateContractForm({ ...form, dueAtLocal: '2030-01-02T10:00' });
  assert.equal(moved.ok, true);
  assert.equal(moved.contract.dueAt, new Date('2030-01-02T10:00').getTime());
});

await test('#304 the panel parses the contract audit trail for the history list', () => {
  const entries = parseContractHistory([
    { revision: 2, previousRevision: 1, actor: 'panel', changedFields: ['dueAt', 7], createdAt: 5000 },
    { revision: 'x', createdAt: 4000 },
    { revision: 1, previousRevision: 0, actor: 'capture', changedFields: ['deliverable'], createdAt: 1000 },
  ]);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0].changedFields, ['dueAt']);
  assert.equal(entries[1].actor, 'capture');
});
