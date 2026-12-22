import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #625: dossier rows show provenance and correction state; retracted
// tombstones never render the retracted fact text.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { DossierRecordRow } = await vite.ssrLoadModule('/src/components/ModeratorDrawer.tsx');
const { responseContracts } = await vite.ssrLoadModule('/src/api/response-contracts.ts');

const tr = (_arabic, english) => english;
const render = (record) => renderToStaticMarkup(React.createElement(DossierRecordRow, { record, tr }));

const base = {
  id: 'fact-1', text: 'Budget is 40k EGP', sourceMessageIds: ['m-1'],
  provenance: 'extraction', status: 'active', createdAt: 1700000000000, updatedAt: 1700000000000,
};

await test('active fact shows text and message provenance', () => {
  const html = render(base);
  assert.ok(html.includes('Budget is 40k EGP'));
  assert.ok(html.includes('From 1 message'));
});

await test('stale fact is marked as re-verifying after a source correction', () => {
  const html = render({ ...base, status: 'stale', staleSince: 1700000001000 });
  assert.ok(html.includes('Budget is 40k EGP'));
  assert.ok(html.includes('Re-verifying after source edit/delete'));
});

await test('retracted fact renders a tombstone without the retracted text', () => {
  const html = render({
    ...base, status: 'retracted', retractReason: 'source_deleted', retractedAt: 1700000001000,
  });
  assert.ok(!html.includes('Budget is 40k EGP'), 'retracted text must not render');
  assert.ok(html.includes('Retracted: source message deleted'));
});

await test('superseded fact renders its supersede tombstone', () => {
  const html = render({ ...base, status: 'superseded', supersededById: 'fact-2' });
  assert.ok(!html.includes('Budget is 40k EGP'));
  assert.ok(html.includes('Superseded after re-extraction'));
});

await test('dossier response contract accepts fact records and rejects malformed ones', () => {
  const dossier = {
    chatId: '201001234567@s.whatsapp.net', name: 'Customer', stage: 'lead',
    facts: ['Budget is 40k EGP'], commitments: [],
    factRecords: [base], commitmentRecords: [], updatedAt: 1700000000000,
  };
  assert.equal(responseContracts.dossier({ dossier }), true);
  assert.equal(responseContracts.dossier({
    dossier: { ...dossier, factRecords: [{ ...base, status: 'gone' }] },
  }), false);
  // Pre-#625 payloads without records still validate.
  const { factRecords: _factRecords, commitmentRecords: _commitmentRecords, ...legacy } = dossier;
  assert.equal(responseContracts.dossier({ dossier: legacy }), true);
});
