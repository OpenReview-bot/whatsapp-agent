import { afterEach, describe, expect, it } from 'bun:test';
import { SetupProgressStore } from '../src/domain/setup-progress-store';
import { deriveSetupState, retiredModelSwap, type SetupProbes, type SetupProgress } from '../src/domain/setup-state';

const none: SetupProgress = { skipped: new Set(), dismissed: false };
const allGood: SetupProbes = {
  businessProfile: { saved: true }, whatsapp: { state: 'connected' }, aiProvider: { configured: true, answered: true }, freshInstall: true,
};
const statuses = (probes: SetupProbes, progress = none) => deriveSetupState(probes, progress).steps.map((step) => [step.id, step.status, step.reason]);
const stores: SetupProgressStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

describe('setup state (#927)', () => {
  it('counts a step done only when its live probe says so', () => {
    expect(statuses({ freshInstall: true })).toEqual([
      ['business_profile', 'attention', 'not_checked'], ['whatsapp', 'attention', 'not_checked'], ['ai_provider', 'attention', 'not_checked'],
    ]);
    expect(statuses({ ...allGood, aiProvider: { configured: true } })[2]).toEqual(['ai_provider', 'attention', 'not_checked']);
    expect(statuses({ ...allGood, aiProvider: { configured: true, answered: false } })[2]).toEqual(['ai_provider', 'attention', 'no_answer']);
    expect(statuses({ ...allGood, aiProvider: { configured: false } })[2]).toEqual(['ai_provider', 'todo', 'no_key']);
    expect(statuses({ ...allGood, whatsapp: { state: 'connecting' } })[1]).toEqual(['whatsapp', 'attention', 'connecting']);
    expect(statuses({ ...allGood, whatsapp: { state: 'disconnected' } })[1]).toEqual(['whatsapp', 'todo', 'disconnected']);
    expect(deriveSetupState(allGood, none)).toMatchObject({ complete: true, showWizard: false });
  });

  it('lets a step be skipped and resumed, and never hides a step that is done', () => {
    const skipped: SetupProgress = { skipped: new Set(['whatsapp', 'business_profile']), dismissed: false };
    expect(statuses({ ...allGood, whatsapp: { state: 'disconnected' } }, skipped)).toEqual([
      ['business_profile', 'done', 'saved'], ['whatsapp', 'skipped', 'disconnected'], ['ai_provider', 'done', 'answered'],
    ]);
  });

  it('opens the wizard by itself only on a fresh install the owner has not closed', () => {
    const half: SetupProbes = { ...allGood, whatsapp: { state: 'disconnected' } };
    expect(deriveSetupState(half, none).showWizard).toBe(true);
    expect(deriveSetupState({ ...half, freshInstall: false }, none).showWizard).toBe(false);
    expect(deriveSetupState(half, { skipped: new Set(), dismissed: true }).showWizard).toBe(false);
  });

  it('names a retired model and the default to use instead', () => {
    expect(retiredModelSwap('gemini-1.5-pro', ['gemini-4-argon'], 'gemini-4-argon')).toEqual({ from: 'gemini-1.5-pro', to: 'gemini-4-argon' });
    expect(retiredModelSwap('gemini-4-argon', ['gemini-4-argon'], 'gemini-4-argon')).toBeUndefined();
    expect(retiredModelSwap(undefined, ['gemini-4-argon'], 'gemini-4-argon')).toBeUndefined();
    expect(retiredModelSwap('  ', ['gemini-4-argon'], 'gemini-4-argon')).toBeUndefined();
  });

  it('keeps skips and the closed wizard across restarts, per brand', () => {
    const store = new SetupProgressStore({ dbPath: ':memory:' });
    stores.push(store);
    store.skip('default', 'whatsapp');
    store.setDismissed('default', true);
    expect(store.read('default')).toEqual({ skipped: new Set(['whatsapp']), dismissed: true });
    expect(store.read('other')).toEqual({ skipped: new Set(), dismissed: false });
    store.resume('default', 'whatsapp');
    store.setDismissed('default', false);
    expect(store.read('default')).toEqual({ skipped: new Set(), dismissed: false });
  });
});

describe('the Settings model at reply time (#927)', () => {
  it('answers with a model the provider knows, and drops a retired one so the provider picks its own', async () => {
    const { liveSettingsModel } = await import('../src/domain/setup-state');
    expect(liveSettingsModel('gemini-4-argon', ['gemini-4-argon'])).toBe('gemini-4-argon');
    expect(liveSettingsModel('gemini-1.5-pro', ['gemini-4-argon'])).toBeUndefined();
    expect(liveSettingsModel('custom-model', [])).toBe('custom-model');
    expect(liveSettingsModel(' ', ['gemini-4-argon'])).toBeUndefined();
  });
});
