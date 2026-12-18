import { afterEach, describe, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { evaluateAutomations } from '../src/crm/automation-engine';
import { runInboundAutomations } from '../src/crm/inbound-automations';
import { isValidAction, isValidTrigger } from '../src/crm/crm-routes';
import type { AutomationRule } from '../src/crm/types';
import type { InteractivePayload, InteractiveSelection } from '../src/domain/interactive-message';

const stores: MemoryStore[] = [];
const makeStore = () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  return memory;
};
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const chatId = '201111111111@s.whatsapp.net';
const matched: InteractiveSelection = {
  status: 'matched', tapKind: 'button_reply', selectedId: 'confirm', selectedTitle: 'Confirm',
  promptMessageId: 'wamid.P1', promptIntentId: 'intent-1'
};
const stale: InteractiveSelection = { ...matched, status: 'stale_prompt' };

const nextPrompt: InteractivePayload = {
  kind: 'buttons', body: 'Hi {{name}}, pick a time',
  buttons: [{ id: 'slot_9', title: '09:00' }, { id: 'slot_18', title: '18:00' }]
};

function rule(overrides: Partial<AutomationRule> = {}): AutomationRule {
  return {
    id: 'rule-1', name: 'Confirm flow', enabled: true, priority: 1,
    trigger: { type: 'interactive_selection', selectionIds: ['confirm'] },
    actions: [{ type: 'send_interactive', interactive: nextPrompt }],
    runCount: 0, createdAt: 1, updatedAt: 1,
    ...overrides
  };
}

describe('#418 interactive_selection automation trigger', () => {
  it('matches a matched tap by selection id, and any matched tap without an id filter', () => {
    expect(evaluateAutomations([rule()], { event: 'inbound_message', text: 'Confirm', selection: matched }))
      .toHaveLength(1);
    expect(evaluateAutomations([rule()], {
      event: 'inbound_message', text: 'Cancel', selection: { ...matched, selectedId: 'cancel' }
    })).toHaveLength(0);
    expect(evaluateAutomations([rule({ trigger: { type: 'interactive_selection' } })],
      { event: 'inbound_message', text: 'Cancel', selection: { ...matched, selectedId: 'cancel' } })).toHaveLength(1);
  });

  it('never fires for stale, unknown or absent selections', () => {
    expect(evaluateAutomations([rule()], { event: 'inbound_message', text: 'Confirm', selection: stale })).toHaveLength(0);
    expect(evaluateAutomations([rule()], {
      event: 'inbound_message', text: 'Confirm', selection: { ...matched, status: 'unknown_selection' }
    })).toHaveLength(0);
    expect(evaluateAutomations([rule()], { event: 'inbound_message', text: 'Confirm' })).toHaveLength(0);
    expect(evaluateAutomations([rule()], { event: 'new_contact', selection: matched })).toHaveLength(0);
  });

  it('keyword triggers still see the tap title text', () => {
    const keyword = rule({ trigger: { type: 'keyword_exact', keywords: ['confirm'] }, actions: [{ type: 'add_tag', tagName: 'confirmed' }] });
    expect(evaluateAutomations([keyword], { event: 'inbound_message', text: 'Confirm', selection: matched })).toHaveLength(1);
  });
});

describe('#418 send_interactive automation action', () => {
  it('sends the next prompt with contact interpolation on a matched tap', async () => {
    const memory = makeStore();
    memory.saveDossier({ chatId, name: 'Sara', stage: 'lead', facts: [], commitments: [], updatedAt: Date.now() });
    const crmStore = memory.getCrmStore();
    crmStore.createAutomation({
      name: 'Confirm flow', enabled: true, priority: 1,
      trigger: { type: 'interactive_selection', selectionIds: ['confirm'] },
      actions: [{ type: 'send_interactive', interactive: nextPrompt }]
    });
    const sent: InteractivePayload[] = [];
    const result = await runInboundAutomations({
      crmStore, memoryStore: memory, chatId, text: 'Confirm', selection: matched,
      sendInteractive: async (_chatId, payload) => { sent.push(payload); }
    });
    expect(result.matchedRuleIds).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toBe('Hi Sara, pick a time');
    expect(result.sentInteractiveBodies).toEqual(['Hi Sara, pick a time']);
  });

  it('does nothing for a stale tap and skips a payload interpolation broke', async () => {
    const memory = makeStore();
    const crmStore = memory.getCrmStore();
    crmStore.createAutomation({
      name: 'Confirm flow', enabled: true, priority: 1,
      trigger: { type: 'interactive_selection' },
      actions: [{ type: 'send_interactive', interactive: { kind: 'buttons', body: 'Hi {{name}}', buttons: [{ id: 'x', title: '{{name}}' }] } }]
    });
    const sent: InteractivePayload[] = [];
    const staleResult = await runInboundAutomations({
      crmStore, memoryStore: memory, chatId, text: 'Confirm', selection: stale,
      sendInteractive: async (_chatId, payload) => { sent.push(payload); }
    });
    expect(staleResult.matchedRuleIds).toHaveLength(0);
    // A 30-char contact name makes the interpolated button title exceed Meta's 20-char cap.
    memory.saveDossier({ chatId, name: 'A'.repeat(30), stage: 'lead', facts: [], commitments: [], updatedAt: Date.now() });
    const broken = await runInboundAutomations({
      crmStore, memoryStore: memory, chatId, text: 'Confirm', selection: matched,
      sendInteractive: async (_chatId, payload) => { sent.push(payload); }
    });
    expect(broken.matchedRuleIds).toHaveLength(1);
    expect(sent).toHaveLength(0);
    expect(broken.sentInteractiveBodies).toEqual([]);
  });

  it('persists interactive triggers and actions through the CRM store decode', () => {
    const memory = makeStore();
    const crmStore = memory.getCrmStore();
    const created = crmStore.createAutomation({
      name: 'Confirm flow', enabled: true, priority: 1,
      trigger: { type: 'interactive_selection', selectionIds: ['confirm'] },
      actions: [{ type: 'send_interactive', interactive: nextPrompt }]
    });
    const loaded = crmStore.getAutomation(created.id);
    expect(loaded?.trigger).toEqual({ type: 'interactive_selection', selectionIds: ['confirm'] });
    expect(loaded?.actions).toEqual([{ type: 'send_interactive', interactive: nextPrompt }]);
  });
});

describe('#418 automation route validation', () => {
  it('accepts valid interactive triggers/actions and rejects invalid ones', () => {
    expect(isValidTrigger({ type: 'interactive_selection' })).toBe(true);
    expect(isValidTrigger({ type: 'interactive_selection', selectionIds: ['confirm'] })).toBe(true);
    expect(isValidTrigger({ type: 'interactive_selection', selectionIds: [''] })).toBe(false);
    expect(isValidTrigger({ type: 'interactive_selection', selectionIds: 'confirm' })).toBe(false);
    expect(isValidAction({ type: 'send_interactive', interactive: nextPrompt })).toBe(true);
    expect(isValidAction({
      type: 'send_interactive',
      interactive: { kind: 'buttons', body: 'x', buttons: [{ id: 'a', title: 't'.repeat(21) }] }
    })).toBe(false);
    expect(isValidAction({ type: 'send_interactive' })).toBe(false);
  });
});
