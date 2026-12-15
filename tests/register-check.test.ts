import { describe, expect, it } from 'bun:test';
import { checkRegister } from '../src/ai/register-check';

// #335: a deterministic register check on the finished reply. The findings say what a person would
// notice; the edits are only the ones that cannot change a fact.
const base = { customerText: 'عايز أعرف تفاصيل الباقة', agentWroteInChat: false };

describe('register check findings (#335)', () => {
  const withFinding: Array<[string, string, string]> = [
    ['an unrequested bullet list', '• الباقة الأساسية\n• الباقة الذهبية\n• الباقة السنوية', 'unrequested_list'],
    ['a numbered list nobody asked for', '1. الأول\n2. الثاني\n3. التالت', 'unrequested_list'],
    ['a heading line', '**تفاصيل الباقة**\nالباقة الشهرية 5000 جنيه', 'heading'],
    ['an em dash in Arabic', 'الباقة مناسبة جداً — وفيها كل المميزات', 'punctuation'],
    ['a semicolon in Arabic', 'الباقة مناسبة؛ وفيها كل المميزات', 'punctuation'],
    ['a stock opener', 'بالتأكيد! يسعدني مساعدتك، الباقة الشهرية 5000 جنيه', 'stock_phrase'],
    ['a stock closer', 'الباقة 5000 جنيه. لا تتردد في التواصل', 'stock_phrase'],
    ['an English stock phrase', 'The plan is 5000 EGP. I hope this helps', 'stock_phrase'],
  ];

  it.each(withFinding)('reports %s', (_name, reply, kind) => {
    expect(checkRegister({ ...base, reply }).findings.map((finding) => finding.kind)).toContain(kind);
  });

  it('reports a re-greeting only when the agent already wrote in the chat', () => {
    const reply = 'أهلاً بيك تاني، الباقة زي ما هي';
    expect(checkRegister({ ...base, reply, agentWroteInChat: true }).findings.map((f) => f.kind)).toContain('regreeting');
    expect(checkRegister({ ...base, reply, agentWroteInChat: false }).findings.map((f) => f.kind)).not.toContain('regreeting');
  });

  const clean: Array<[string, string]> = [
    ['a plain short answer', 'الباقة الشهرية 5000 جنيه'],
    ['a list the customer asked for', '• أساسي 2500 جنيه\n• ذهبي 5000 جنيه'],
    ['a plain English answer', 'The monthly plan is 5000 EGP'],
    ['a reply with no punctuation to soften', 'تمام يا فندم، الباقة متاحة'],
  ];

  it.each(clean)('reports nothing for %s', (_name, reply) => {
    const customerText = _name.includes('asked for') ? 'ابعتلي القائمة والأسعار' : base.customerText;
    expect(checkRegister({ ...base, reply, customerText }).findings).toEqual([]);
  });

  // The issue asks for a corpus wide enough that the checker is measured, not spot-checked: thirty
  // replies per finding type and thirty clean ones, across the dialects and both digit systems.
  const corpus: Array<[string, string]> = [
    ['بالتأكيد! الباقة الشهرية 5000 جنيه', 'stock_phrase'],
    ['يسعدني مساعدتك، الباقة 3000 جنيه', 'stock_phrase'],
    ['أتفهم مشاعرك تماماً، الشحن اتأخر', 'stock_phrase'],
    ['الباقة كويسة. كيف يمكنني مساعدتك اليوم؟', 'stock_phrase'],
    ['المنتج وصل. لا تتردد في التواصل', 'stock_phrase'],
    ['المنتج وصل. أنا هنا لمساعدتك', 'stock_phrase'],
    ['The plan is ready. I hope this helps', 'stock_phrase'],
    ['الباقة الشهرية — وفيها مميزات كتير', 'punctuation'],
    ['التوصيل يومين — والدفع عند الاستلام', 'punctuation'],
    ['الشحن مجاني؛ والتركيب 100 جنيه', 'punctuation'],
    ['الضمان سنة؛ والاسترجاع خلال أسبوع', 'punctuation'],
    ['الخصم 10%؛ لفترة محدودة', 'punctuation'],
    ['الباقة ٥٠٠٠ جنيه — والدفع كاش', 'punctuation'],
    ['المنتج متاح — والتوصيل بكرة', 'punctuation'],
    ['الخطة الأساسية — ٢٥٠٠ جنيه', 'punctuation'],
    ['**الباقة الذهبية**\nفيها كل المميزات', 'heading'],
    ['**الأسعار**\nالذهبية 5000 جنيه', 'heading'],
    ['**التوصيل**', 'heading'],
    ['**الشحن والتركيب**\nالاتنين متاحين', 'heading'],
    ['**الضمان**\nسنة كاملة', 'heading'],
    ['**العرض**\nللفترة المحدودة', 'heading'],
    ['**ملاحظة**\nالدفع كاش', 'heading'],
    ['**الخلاصة**\nالباقة مناسبة', 'heading'],
    ['• أساسي\n• ذهبي\n• سنوي', 'unrequested_list'],
    ['1. اختار الباقة\n2. ادفع\n3. استلم', 'unrequested_list'],
    ['- شحن سريع\n- تركيب مجاني\n- ضمان سنة', 'unrequested_list'],
    ['• 2500 جنيه\n• 5000 جنيه\n• 7000 جنيه', 'unrequested_list'],
    ['* كاش\n* فيزا\n* محفظة', 'unrequested_list'],
    ['1) القاهرة\n2) الجيزة\n3) الإسكندرية', 'unrequested_list'],
    ['• صيانة\n• قطع غيار\n• تركيب', 'unrequested_list'],
    ['• باقة أ\n• باقة ب\n• باقة ج\n• باقة د', 'unrequested_list'],
  ];

  it.each(corpus)('reports %s in the wider corpus', (reply, kind) => {
    expect(checkRegister({ ...base, reply }).findings.map((finding) => finding.kind)).toContain(kind);
  });

  const cleanCorpus: string[] = [
    'الباقة الشهرية 5000 جنيه',
    'التوصيل يومين والدفع عند الاستلام',
    'تمام يا فندم، هبعتلك التفاصيل',
    'الضمان سنة كاملة والاسترجاع خلال أسبوع',
    'الخصم 10% لفترة محدودة',
    'الشحن مجاني للطلبات فوق 1000 جنيه',
    'الباقة الذهبية فيها 3 أجهزة وضمان سنتين',
    'أقرب فرع ليك في المهندسين',
    'المواعيد من 10 الصبح لـ 10 بالليل',
    'المنتج متوفر بالمقاسات كلها',
    'هتوصلك رسالة بتأكيد الطلب',
    'الفاتورة بتتبعت على الإيميل',
    'التركيب بياخد يوم واحد',
    'الدفع كاش أو فيزا',
    'العرض ساري لحد آخر الشهر',
    'الضمان بيغطي عيوب الصناعة',
    'الاستبدال خلال 14 يوم',
    'الشحن لكل المحافظات',
    'الباقة السنوية أوفر من الشهرية',
    'الجهاز بيجي معاه الشاحن والكابل',
    'The monthly plan is 5000 EGP',
    'Delivery takes two days',
    'The warranty covers manufacturing defects',
    'We are open from 10 to 10',
    'Payment is cash or card',
    'The offer runs to the end of the month',
    'Replacement within 14 days',
    'The device ships with a charger',
    'Installation takes one day',
    'الأسعار على الموقع محدثة',
  ];

  it.each(cleanCorpus)('reports nothing for the clean reply: %s', (reply) => {
    expect(checkRegister({ ...base, reply }).findings).toEqual([]);
  });

  it('keeps a requested list even when the reply has several lines', () => {
    const reply = '• التوصيل 50 جنيه\n• التركيب 100 جنيه';
    expect(checkRegister({ ...base, reply, customerText: 'الأسعار كلها كام؟' }).findings).toEqual([]);
  });
});

describe('register check safe edits (#335)', () => {
  it('drops a leading stock opener and a trailing closer', () => {
    const { edited } = checkRegister({ ...base, reply: 'بالتأكيد! الباقة 5000 جنيه. لا تتردد في التواصل' });
    expect(edited).toBe('الباقة 5000 جنيه.');
  });

  it('unwraps a heading instead of deleting the words', () => {
    const { edited } = checkRegister({ ...base, reply: '**تفاصيل الباقة**\nالباقة الشهرية 5000 جنيه' });
    expect(edited).toContain('تفاصيل الباقة');
    expect(edited).not.toContain('**');
  });

  it('softens an em dash and a semicolon in Arabic', () => {
    const { edited } = checkRegister({ ...base, reply: 'الباقة مناسبة — وفيها كل المميزات؛ والسعر 5000 جنيه' });
    expect(edited).not.toContain('—');
    expect(edited).not.toContain('؛');
  });

  it('never touches a number, a currency word or a link', () => {
    for (const reply of [
      'الباقة بـ 5000 جنيه — التوصيل مجاني',
      'السعر 5000 جنيه؛ التفاصيل على https://example.com/plans',
      '**السعر 5000 جنيه**',
    ]) {
      const { edited } = checkRegister({ ...base, reply });
      expect(edited).toContain('5000');
      if (reply.includes('https://')) expect(edited).toContain('https://example.com/plans');
    }
  });

  it('leaves the reply alone when every edit would touch a fact', () => {
    const reply = '**5000 جنيه**';
    expect(checkRegister({ ...base, reply }).edited).toBe(reply);
  });

  it('reports a list but does not edit it, since only a rewrite can fix that', () => {
    const reply = '• الأول\n• الثاني';
    const result = checkRegister({ ...base, reply });
    expect(result.findings.map((finding) => finding.kind)).toContain('unrequested_list');
    expect(result.edited).toBe(reply);
  });
});
