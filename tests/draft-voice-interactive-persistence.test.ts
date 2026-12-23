import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/domain/db';
import type { AgentDraft } from '../src/domain/types';
import type { InteractivePayload } from '../src/domain/interactive-message';

// The moderator puts the voice-note choice and the interactive prompt on a draft before saving it.
// Both have to survive a reload, or the approve route sends a voice-note draft as plain text.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'draft-voice-'));
  dirs.push(dir);
  return join(dir, 'store.sqlite');
}

const buttons: InteractivePayload = {
  kind: 'buttons',
  body: 'تحب نحجز امتى؟',
  buttons: [{ id: 'today', title: 'النهارده' }, { id: 'tomorrow', title: 'بكره' }],
};

function draft(id: string, extra: Partial<AgentDraft> = {}): AgentDraft {
  return {
    id, chatId: 'chat-a', incomingMessageId: `in-${id}`, incomingText: 'ابعتلي فويس',
    proposedReply: 'أهلا بيك', reasoning: 'test', confidence: 0.9, status: 'pending', createdAt: 1000,
    ...extra,
  };
}

describe('draft voice-note and interactive persistence', () => {
  it('keeps sendAsVoiceNote and the interactive prompt across a reopen', () => {
    const path = tempPath();
    const store = new SqliteStore({ dbPath: path });
    store.saveDraft(draft('voice', { sendAsVoiceNote: true }));
    store.saveDraft(draft('choices', { interactive: buttons }));
    store.saveDraft(draft('plain'));
    store.close();

    const reopened = new SqliteStore({ dbPath: path });
    expect(reopened.getDraft('voice')?.sendAsVoiceNote).toBe(true);
    expect(reopened.getDraft('voice')?.interactive).toBeUndefined();
    expect(reopened.getDraft('choices')?.interactive).toEqual(buttons);
    expect(reopened.getDraft('choices')?.sendAsVoiceNote).toBeUndefined();
    expect(reopened.getDraft('plain')?.sendAsVoiceNote).toBeUndefined();
    expect(reopened.getDraft('plain')?.interactive).toBeUndefined();
    reopened.close();
  });

  it('updates both fields when the same draft is saved again', () => {
    const store = new SqliteStore({ dbPath: tempPath() });
    store.saveDraft(draft('d1', { sendAsVoiceNote: true, interactive: buttons }));
    store.saveDraft(draft('d1', { proposedReply: 'نسخة معدلة' }));
    const reread = store.getDraft('d1');
    expect(reread?.proposedReply).toBe('نسخة معدلة');
    expect(reread?.sendAsVoiceNote).toBeUndefined();
    expect(reread?.interactive).toBeUndefined();
    store.close();
  });

  it('reads a stored prompt that fails validation as no prompt', () => {
    const path = tempPath();
    const store = new SqliteStore({ dbPath: path });
    store.saveDraft(draft('bad', { interactive: buttons }));
    store.close();
    const raw = new Database(path);
    raw.run(`UPDATE drafts SET interactive_json = '{"kind":"buttons","body":"","buttons":[]}' WHERE id = 'bad';`);
    raw.close();
    const reopened = new SqliteStore({ dbPath: path });
    expect(reopened.getDraft('bad')?.interactive).toBeUndefined();
    reopened.close();
  });
});
