import { describe, expect, it } from 'bun:test';
import { BrandKnowledgeStore } from '../src/agent/brand-knowledge';
import { chunkByTemplate, CHUNK_TEMPLATES, isChunkTemplate } from '../src/domain/chunk-templates';

// #978: the owner picks how a source is cut. A table keeps its header, a policy keeps each clause
// with its exception, and a source uploaded without a template is cut exactly as before.

const PRICES = `Size,Price,Stock
S,250,12
M,275,4
L,300,0`;

const POLICY = `Returns
1. Unused items can be returned within 14 days of delivery.
2. Opened items are accepted only if faulty.
Shipping
3. Delivery takes 2 to 4 working days inside Cairo.`;

const QA = `Q: Do you deliver to Alexandria?
A: Yes, next working day.

Q: Can I pay on delivery?
A: Only inside Cairo.`;

describe('chunkByTemplate', () => {
  it('cuts prose exactly as the ingest did before templates existed', () => {
    const content = 'x'.repeat(2500);
    const chunks = chunkByTemplate({ content, type: 'text', template: 'prose' });
    expect(chunks.map((chunk) => chunk.text.length)).toEqual([1000, 1000, 500]);
    expect(chunks.map((chunk) => chunk.location)).toEqual(['section:1', 'section:2', 'section:3']);
  });

  it('keeps a csv row per chunk in the prose template', () => {
    const chunks = chunkByTemplate({ content: PRICES, type: 'csv', template: 'prose' });
    expect(chunks).toHaveLength(4);
    expect(chunks[0]?.location).toBe('row:1');
  });

  it('carries the column labels with every price-table row', () => {
    const chunks = chunkByTemplate({ content: PRICES, type: 'csv', template: 'price_table' });
    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toEqual({ text: 'Size: S · Price: 250 · Stock: 12', location: 'row:1' });
    expect(chunks[2]?.text).toContain('Price: 300');
    // The header is not a chunk of its own: it would otherwise be retrievable as a row of prices.
    expect(chunks.some((chunk) => chunk.text === 'Size,Price,Stock')).toBe(false);
  });

  it('accepts a pipe-separated table as well as a comma-separated one', () => {
    const chunks = chunkByTemplate({ content: 'Size | Price\nS | 250', type: 'text', template: 'price_table' });
    expect(chunks[0]?.text).toBe('Size: S · Price: 250');
  });

  it('keeps each question with its answer', () => {
    const chunks = chunkByTemplate({ content: QA, type: 'faq', template: 'qa_pairs' });
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.text).toContain('Do you deliver to Alexandria?');
    expect(chunks[0]?.text).toContain('Yes, next working day.');
    expect(chunks[0]?.location).toBe('qa:1');
    expect(chunks[1]?.text).toContain('Can I pay on delivery?');
  });

  it('splits a faq written without blank lines on its question markers', () => {
    const inline = 'Q: Do you deliver? A: Yes.\nQ: Can I pay on delivery? A: Only inside Cairo.';
    const chunks = chunkByTemplate({ content: inline, type: 'faq', template: 'qa_pairs' });
    expect(chunks).toHaveLength(2);
    expect(chunks[1]?.text).toContain('Only inside Cairo.');
  });

  it('keeps each policy clause with the heading above it', () => {
    const chunks = chunkByTemplate({ content: POLICY, type: 'text', template: 'return_policy' });
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks[0]?.text).toContain('Returns');
    expect(chunks[0]?.text).toContain('14 days');
    expect(chunks[2]?.text).toContain('Shipping');
    expect(chunks[2]?.text).toContain('working days');
  });

  it('keeps one product per chunk on a product sheet', () => {
    const sheet = `Classic Tee\nFabric: cotton\nSizes: S to XL\n\nHoodie\nFabric: fleece\nSizes: M to XXL`;
    const chunks = chunkByTemplate({ content: sheet, type: 'text', template: 'product_sheet' });
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.text).toContain('Classic Tee');
    expect(chunks[1]?.text).toContain('Hoodie');
    expect(chunks[0]?.location).toBe('product:1');
  });

  it('falls back to the prose cut for a table with no rows under its header', () => {
    const chunks = chunkByTemplate({ content: 'Size,Price', type: 'csv', template: 'price_table' });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.location).toBe('row:1');
  });

  it('is pure: the same source and template give the same chunks', () => {
    const first = chunkByTemplate({ content: POLICY, type: 'text', template: 'return_policy' });
    const second = chunkByTemplate({ content: POLICY, type: 'text', template: 'return_policy' });
    expect(first).toEqual(second);
  });

  it('recognises exactly the templates it declares', () => {
    expect(CHUNK_TEMPLATES).toEqual(['prose', 'price_table', 'return_policy', 'qa_pairs', 'product_sheet']);
    expect(isChunkTemplate('price_table')).toBe(true);
    expect(isChunkTemplate('price-table')).toBe(false);
    expect(isChunkTemplate(undefined)).toBe(false);
  });
});

describe('ingest with a template', () => {
  const TABLE = 'Size,Price\nS,250\nM,275';

  it('cuts by the chosen template when the flag is on, and keeps the labels', async () => {
    process.env.WA_BRAND_CHUNK_TEMPLATES = '1';
    try {
      const store = new BrandKnowledgeStore({ dbPath: ':memory:' });
      try {
        const { versionId } = await store.ingest({
          brandId: 'b1', type: 'csv', locator: 'prices.csv', content: TABLE, authority: 'official', chunkTemplate: 'price_table',
        });
        const { evidence } = await store.retrieve({ brandId: 'b1', question: 'price of size M' });
        const row = evidence.find((entry) => entry.versionId === versionId && entry.text.includes('Price: 275'));
        expect(row).toBeDefined();
        expect(row?.text).toBe('Size: M · Price: 275');
      } finally {
        store.close();
      }
    } finally {
      delete process.env.WA_BRAND_CHUNK_TEMPLATES;
    }
  });

  it('ignores the template with the flag off, so the cut is the one that shipped before', async () => {
    delete process.env.WA_BRAND_CHUNK_TEMPLATES;
    const store = new BrandKnowledgeStore({ dbPath: ':memory:' });
    try {
      const { versionId } = await store.ingest({
        brandId: 'b1', type: 'csv', locator: 'prices.csv', content: TABLE, authority: 'official', chunkTemplate: 'price_table',
      });
      const { evidence } = await store.retrieve({ brandId: 'b1', question: 'price size M' });
      const row = evidence.find((entry) => entry.versionId === versionId && entry.text.includes('275'));
      expect(row?.text).toBe('M,275');
    } finally {
      store.close();
    }
  });
});
