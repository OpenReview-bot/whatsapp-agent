import { describe, expect, test } from 'bun:test';
import {
  canComposeFlow,
  draftFlowSendPayload,
  flowReceiptStatus,
  selectableFlows,
} from '../src/lib/flow-composer';

describe('flow composer helpers (#900)', () => {
  test('only direct chats with Meta Cloud capability can compose flows', () => {
    expect(canComposeFlow('201112223333@s.whatsapp.net', false, true)).toBe(true);
    expect(canComposeFlow('201112223333@s.whatsapp.net', false, false)).toBe(false);
    expect(canComposeFlow('123456@g.us', true, true)).toBe(false);
    expect(canComposeFlow(undefined, false, true)).toBe(false);
  });

  test('filters to published, non-missing, structurally valid flows only', () => {
    const flows = [
      { flowId: 'f_pub', name: 'Published', status: 'published', structureValid: true, sendable: true },
      { flowId: 'f_draft', name: 'Draft', status: 'draft', structureValid: true, sendable: false },
      { flowId: 'f_invalid', name: 'Invalid', status: 'published', structureValid: false, sendable: false },
      { flowId: 'f_gone', name: 'Gone', status: 'published', structureValid: true, sendable: false, missingSince: 100 },
    ];
    expect(selectableFlows(flows).map((f) => f.flowId)).toEqual(['f_pub']);
  });

  test('validates send drafts and maps receipt states honestly', () => {
    expect(draftFlowSendPayload('', 'Hello', 'Open').ok).toBe(false);
    expect(draftFlowSendPayload('f_pub', '', 'Open').ok).toBe(false);
    expect(draftFlowSendPayload('f_pub', 'Hello', '').ok).toBe(false);
    expect(draftFlowSendPayload('f_pub', 'Please fill this form', 'Open form').ok).toBe(true);

    expect(flowReceiptStatus('accepted')).toBe('sent');
    expect(flowReceiptStatus('delivered')).toBe('sent');
    expect(flowReceiptStatus('failed')).toBe('rejected');
    expect(flowReceiptStatus('superseded')).toBe('rejected');
    expect(flowReceiptStatus('uncertain')).toBe('pending');
    expect(flowReceiptStatus('queued')).toBe('pending');
  });
});
