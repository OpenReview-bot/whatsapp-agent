import { describe, expect, it } from 'bun:test';
import { compileBrandArtifacts } from '../src/domain/brand-compile';

describe('BrandBrain compile preview (#1084)', () => {
  it('outlines where the knowledge sits, chunk by chunk', () => {
    const preview = compileBrandArtifacts([
      { content: 'سياسة الاسترجاع\nالعميل يقدر يرجع خلال 14 يوم.', location: 'returns.md#1' },
      { content: 'الاستثناءات\nالمنتجات المخصصة مش بترجع.', location: 'returns.md#2' },
      { content: 'الاستبدال\nالاستبدال خلال 7 أيام.', location: 'returns.md#2' },
    ]);
    expect(preview.outline).toEqual([
      { location: 'returns.md#1', chunks: 1, opening: 'سياسة الاسترجاع' },
      { location: 'returns.md#2', chunks: 2, opening: 'الاستثناءات' },
    ]);
    expect(preview.counts.outline).toBe(2);
  });

  it('reads Q/A pairs written as labels, in Arabic and in English', () => {
    const preview = compileBrandArtifacts([
      { content: 'س: هل التوصيل متاح للجيزة؟\nج: أيوه، خلال 48 ساعة.', location: 'faq.md#1' },
      { content: 'Q: Do you ship to Alexandria?\nA: Yes, next day.', location: 'faq.md#2' },
    ]);
    expect(preview.faq).toEqual([
      { question: 'هل التوصيل متاح للجيزة؟', answer: 'أيوه، خلال 48 ساعة.', location: 'faq.md#1' },
      { question: 'Do you ship to Alexandria?', answer: 'Yes, next day.', location: 'faq.md#2' },
    ]);
  });

  it('reads a question line followed by its answer in prose', () => {
    const preview = compileBrandArtifacts([
      { content: 'هل ينفع أدفع عند الاستلام؟\nأيوه، الدفع عند الاستلام متاح لكل المحافظات.', location: 'policy.md#3' },
    ]);
    expect(preview.faq).toEqual([
      { question: 'هل ينفع أدفع عند الاستلام؟', answer: 'أيوه، الدفع عند الاستلام متاح لكل المحافظات.', location: 'policy.md#3' },
    ]);
  });

  it('turns numbered steps into a case playbook, titled by its heading', () => {
    const preview = compileBrandArtifacts([
      { content: 'خطوات الاسترجاع لو العميل فتح الكرتونة\n1. اطلب صورة للمنتج\n2. سجّل الشكوى\n3. ابعته للمخزن', location: 'returns.md#4' },
    ]);
    expect(preview.playbook).toEqual([{
      title: 'خطوات الاسترجاع لو العميل فتح الكرتونة',
      location: 'returns.md#4',
      steps: ['اطلب صورة للمنتج', 'سجّل الشكوى', 'ابعته للمخزن'],
    }]);
  });

  it('proposes no playbook from a single numbered line', () => {
    const preview = compileBrandArtifacts([{ content: 'ملاحظة\n1. الخط الساخن شغال 9 لـ 5', location: 'x#1' }]);
    expect(preview.playbook).toEqual([]);
    expect(preview.notes).toContain('No numbered steps were found, so there is no case playbook to propose.');
  });

  it('says so when the source holds nothing, instead of showing an empty page as an answer', () => {
    const preview = compileBrandArtifacts([]);
    expect(preview.counts).toEqual({ outline: 0, faq: 0, playbook: 0 });
    expect(preview.notes).toContain('This source holds no chunks yet, so there is nothing to compile.');
  });

  it('names a chunk with no location rather than citing it to nowhere', () => {
    const preview = compileBrandArtifacts([{ content: 'س: هل عندكم فرع في المعادي؟\nج: أيوه.', location: '  ' }]);
    expect(preview.notes).toContain('Some chunks carry no location, so their artifacts cannot be traced back to a place in the source.');
  });

  it('stops at the cap and says it did, so a partial read never looks complete', () => {
    const many = Array.from({ length: 205 }, (_, index) => ({ content: `سياسة ${index}`, location: `p#${index}` }));
    const preview = compileBrandArtifacts(many);
    expect(preview.truncated).toBe(true);
    expect(preview.counts.outline).toBe(200);
    expect(preview.notes).toContain('Read the first 200 chunks of 205; the rest was not read.');
  });

  it('is deterministic: the same chunks give the same artifacts', () => {
    const chunks = [{ content: 'Q: هل الشحن مجاني؟\nA: فوق 500 جنيه.', location: 'faq#1' }];
    expect(compileBrandArtifacts(chunks)).toEqual(compileBrandArtifacts(chunks));
  });
});
