import { describe, expect, it, spyOn } from 'bun:test';
import { enforceSplitInvariant, MessageSplitter, normalizeForSplitCheck } from '../src/domain/message-splitter';

// WA-AUDIT (#328): splitting a reply into bubbles must never add, drop or reorder text.
const splitter = new MessageSplitter();
const same = (input: string, bubbles: string[]) =>
  expect(normalizeForSplitCheck(bubbles.join('\n'))).toBe(normalizeForSplitCheck(input));

describe('MessageSplitter keeps every character of the reply (#328)', () => {
  const reported = [
    'السعر 1.5 مليون شامل الضريبة. والتسليم خلال 30 يوم من تاريخ التعاقد يا فندم، تحب أبعتلك العقد؟',
    'سعر الكيلو 12.75 جنيه. والتوصيل للمعادي مجاني لو الطلب فوق 300 جنيه يا فندم تحب أسجلهولك؟',
    'ميعادك يوم الخميس الساعة 4.30 العصر. العنوان 15 شارع 9 المعادي. لو حابب تغير الميعاد قولي',
    'معلش يا فندم.. الطلب اتأخر شوية عشان الزحمة.. هيوصلك بكرة الصبح إن شاء الله وهبعتلك رقم الشحنة أول ما يطلع',
    'تمام يا فندم. ابعتلي الـ details وأنا هشوف الـ schedule. الـ meeting ممكن يبقى بكرة 3.30 لو يناسبك؟',
    'الباقات عندنا:\n- الشهرية 500 جنيه\n- السنوية 5000 جنيه\n- الشركات حسب العدد\nتحب أي واحدة؟',
    'أهلا بيك! عندنا عرض النهاردة… خصم 10% على كل الباقات. تحب تعرف التفاصيل؟ ابعتلي اسمك ورقمك وأنا هكلمك',
  ];

  for (const text of reported) {
    it(`returns the reply unchanged: ${text.slice(0, 32)}`, () => {
      same(text, splitter.split(text));
    });
  }

  it('keeps the decimal price whole inside one bubble', () => {
    const bubbles = splitter.split(reported[0] ?? '');
    expect(bubbles.some((b) => b.includes('1.5 مليون'))).toBe(true);
    expect(bubbles.some((b) => b.startsWith('5 مليون'))).toBe(false);
  });

  it('keeps one list item per line', () => {
    const bubbles = splitter.split(reported[5] ?? '');
    const joined = bubbles.join('\n');
    expect(joined).toContain('- الشهرية 500 جنيه\n- السنوية 5000 جنيه\n- الشركات حسب العدد');
  });

  it('keeps line breaks when more than three ||| parts are joined', () => {
    const bubbles = splitter.split('أهلا|||السعر 200 جنيه|||التوصيل مجاني|||تحب أطلبهولك؟');
    expect(bubbles).toEqual(['أهلا', 'السعر 200 جنيه', 'التوصيل مجاني\nتحب أطلبهولك؟']);
  });

  it('still splits a long reply at real sentence ends', () => {
    const text = 'أهلا بحضرتك يا فندم، نورتنا النهاردة وإن شاء الله نقدر نساعدك في كل اللي محتاجه من الخدمات اللي عندنا. '
      + 'الباقة الشهرية بـ 500 جنيه والسنوية بـ 5000 جنيه وفيها خصم كويس جدا مقارنة بالشهري لو هتستخدمها طول السنة. '
      + 'تحب أبعتلك التفاصيل كاملة على الواتساب؟';
    const bubbles = splitter.split(text);
    expect(bubbles.length).toBeGreaterThan(1);
    same(text, bubbles);
  });

  it('holds for 1,000 generated replies mixing decimals, times, ellipses, emoji, URLs and lists', () => {
    const pieces = [
      'السعر 1.5 مليون', 'الساعة 4.30 العصر', 'معلش..', 'استنى شوية...', 'تمام…', 'ابعتلي على https://shop.example.com/p?id=3.5',
      'الخصم 12.75%', 'Total is 3.99 USD', 'تحب تيجي؟', 'Great!', '😊👍', 'الـ meeting بكرة', 'د. أحمد هيكلمك',
      '\n- البند الأول 100 جنيه', '\n2) البند التاني', '\n\n', 'والتوصيل مجاني.', 'قولي', 'شكرا يا فندم!', 'v2.1.0 نزلت',
    ];
    let seed = 7;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
    for (let i = 0; i < 1000; i++) {
      const count = 3 + (next() % 12);
      const text = Array.from({ length: count }, () => pieces[next() % pieces.length]).join(next() % 3 === 0 ? '' : ' ');
      same(text, splitter.split(text));
    }
  });
});

describe('enforceSplitInvariant (#328)', () => {
  it('sends the reply as one bubble and logs when the bubbles lost text', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const input = 'السعر 1.5 مليون. قولي';
      expect(enforceSplitInvariant(input, ['5 مليون.'])).toEqual([input]);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(JSON.parse(line)).toMatchObject({ level: 'warn', event: 'splitter_invariant_failed' });
      expect(line).not.toContain('مليون');
    } finally {
      warn.mockRestore();
    }
  });

  it('returns the bubbles untouched when nothing was lost', () => {
    expect(enforceSplitInvariant('أهلا|||تمام', ['أهلا', 'تمام'])).toEqual(['أهلا', 'تمام']);
  });

  it('handles long runs of repeated terminators in linear time without ReDoS', () => {
    const adversarial = `${'!'.repeat(50_000)}x`;
    const started = performance.now();
    const bubbles = splitter.split(adversarial);
    const elapsedMs = performance.now() - started;
    expect(bubbles).toEqual([adversarial]);
    expect(elapsedMs).toBeLessThan(100);
  });
});
