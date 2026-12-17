import type { Context, Hono } from 'hono';
import {
  IDENTITY_REVIEW_PAGE_LIMIT,
  isIdentityReviewCursor,
  type ContactIdentityDirectory,
  type IdentityReviewCursor,
} from '../identity/contact-directory';

export interface OwnerIdentityReview {
  brandId: string;
  directory: Pick<ContactIdentityDirectory, 'pendingReviewPage'>;
}

function decodeCursor(input: string): IdentityReviewCursor | undefined {
  const match = /^(\d{1,16}):([0-9a-f-]{36})$/.exec(input);
  if (!match) return undefined;
  const cursor = { createdAt: Number(match[1]), id: match[2] ?? '' };
  return isIdentityReviewCursor(cursor) ? cursor : undefined;
}

export function registerOwnerIdentityReview(app: Hono, source: OwnerIdentityReview, isOwner: (context: Context) => boolean): void {
  const read = (c: Context) => {
    c.header('Cache-Control', 'no-store');
    if (!isOwner(c)) return c.json({ error: 'Owner authentication required' }, 403);
    const query = new URL(c.req.url).searchParams;
    if ([...query.keys()].some((key) => key !== 'limit' && key !== 'after') ||
      query.getAll('limit').length > 1 || query.getAll('after').length > 1) {
      return c.json({ error: 'Invalid identity review page' }, 400);
    }
    const rawLimit = query.get('limit') ?? '25';
    const rawAfter = query.get('after');
    const after = rawAfter === null ? undefined : decodeCursor(rawAfter);
    const limit = Number(rawLimit);
    if (!/^[1-9]\d?$/.test(rawLimit) || limit > IDENTITY_REVIEW_PAGE_LIMIT || (rawAfter !== null && !after)) {
      return c.json({ error: 'Invalid identity review page' }, 400);
    }
    try {
      const page = source.directory.pendingReviewPage(source.brandId, { limit, after });
      return c.json({
        reviews: page.reviews.map(({ id, firstJid, secondJid, reason, createdAt }) =>
          ({ id, firstJid, secondJid, reason, createdAt, candidateOnly: true })),
        nextCursor: page.next ? `${page.next.createdAt}:${page.next.id}` : null,
      });
    } catch {
      return c.json({ error: 'Identity reviews unavailable' }, 503);
    }
  };
  app.get('/api/crm/identity-reviews', read);
}
