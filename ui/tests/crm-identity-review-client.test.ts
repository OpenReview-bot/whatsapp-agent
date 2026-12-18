import { expect, spyOn, test } from 'bun:test';
import { crmApi } from '../src/api/crm';

const identity = '19a019a0-81a9-944a-a374-696ba5469bcf';
const after = `1700000000000:${identity}`;
const row = {
  id: identity,
  firstJid: '201000001234@s.whatsapp.net',
  secondJid: '100000001234@lid',
  reason: 'matching_display_name',
  createdAt: 1700000000000,
  candidateOnly: true
};
const page = { reviews: [row], nextCursor: after };

test('reads one page with a scoped GET, never supplies a brand or sends a body', async () => {
  const controller = new AbortController();
  const fetcher = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(page));
  try {
    expect(await crmApi.listIdentityReviews({ after, signal: controller.signal })).toEqual(page);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      `/api/crm/identity-reviews?limit=25&after=${encodeURIComponent(after)}`,
      expect.objectContaining({ method: 'GET', signal: controller.signal, cache: 'no-store', redirect: 'error' })
    );
    expect(fetcher.mock.calls[0]?.[1]?.body).toBeUndefined();
  } finally {
    fetcher.mockRestore();
  }
});

test('rejects a claimed confirmed relationship, unsupported IDs, and opaque response extras', async () => {
  const fetcher = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ ...page, reviews: [{ ...row, candidateOnly: false }] }))
    .mockResolvedValueOnce(Response.json({ ...page, reviews: [{ ...row, secondJid: '12036301234@g.us' }] }))
    .mockResolvedValueOnce(Response.json({ ...page, reviews: [{ ...row, phoneNumber: 'should-not-be-here' }] }));
  try {
    for (let i = 0; i < 3; i += 1) {
      await expect(crmApi.listIdentityReviews()).rejects.toThrow('Invalid CRM JSON response');
    }
  } finally {
    fetcher.mockRestore();
  }
});
