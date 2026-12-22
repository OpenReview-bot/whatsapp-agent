import { describe, expect, it } from 'bun:test';
import { responseContracts } from '../src/api/response-contracts';

const buttons = {
  kind: 'buttons', body: 'Confirm your order?',
  buttons: [{ id: 'confirm', title: 'Confirm' }, { id: 'cancel', title: 'Cancel' }]
};

describe('#418 UI interactive response contracts', () => {
  it('accepts a sendInteractive response with native delivery', () => {
    expect(responseContracts.sendInteractive({
      success: true, state: 'accepted', intentId: 'i1', deliveryMode: 'interactive', needsReconciliation: false,
      message: {
        id: 'm1', chatId: 'c1', sender: 'me', text: 'Confirm your order?\n[Confirm · Cancel]',
        timestamp: 1, isFromMe: true, type: 'text', interactive: buttons
      }
    })).toBe(true);
  });

  it('accepts a message carrying a matched tap selection', () => {
    expect(responseContracts.chatMessages({
      messages: [{
        id: 'm2', chatId: 'c1', sender: 'c1', text: 'Confirm', timestamp: 2, isFromMe: false, type: 'text',
        interactiveSelection: {
          status: 'matched', tapKind: 'button_reply', selectedId: 'confirm',
          selectedTitle: 'Confirm', promptMessageId: 'wamid.P1'
        }
      }]
    })).toBe(true);
  });

  it('rejects a malformed interactive payload on a message', () => {
    expect(responseContracts.chatMessages({
      messages: [{
        id: 'm3', chatId: 'c1', sender: 'me', text: 'x', timestamp: 3, isFromMe: true, type: 'text',
        interactive: { kind: 'buttons', body: 'x', buttons: [{ id: 7, title: 'A' }] }
      }]
    })).toBe(false);
  });

  it('rejects an unknown selection status', () => {
    expect(responseContracts.chatMessages({
      messages: [{
        id: 'm4', chatId: 'c1', sender: 'c1', text: 'x', timestamp: 4, isFromMe: false, type: 'text',
        interactiveSelection: { status: 'maybe', tapKind: 'button_reply', selectedId: 'a', selectedTitle: 'A' }
      }]
    })).toBe(false);
  });
});
