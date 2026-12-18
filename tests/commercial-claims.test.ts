import { describe, expect, it } from 'bun:test';
import { extractCommitments, extractCommercialClaims, verifyCommercialClaims } from '../src/domain/commercial-claims';

// #318 / #320: prices and discounts in a reply are checked against the turn's evidence.
const claims = (text: string) => extractCommercialClaims(text).map(({ kind, value }) => `${kind}:${value}`);
const commitments = (text: string) => extractCommitments(text).map(({ commitment }) => commitment);

const FIXTURE_CASES: Array<[string, string[]]> = [
  ['الباقة الذهبية ليك بـ 3000 جنيه بس بخصم 40%', ['amount:3000', 'percent:40']],
  ['السعر 5,000 جنيه', ['amount:5000']],
  ['السعر ٥٠٠٠ ج.م', ['amount:5000']],
  ['خصم ١٠٪ والإجمالي ٤٥٠٠ جنيه', ['percent:10', 'amount:4500']],
  ['خصم 15 في المية النهاردة بس', ['percent:15']],
  ['هتبقى بـ 5 آلاف جنيه', ['amount:5000']],
  ['the total is 4.5k EGP', ['amount:4500']],
  ['السعر 1.5 مليون جنيه', ['amount:1500000']],
  ['الباقة بـ 199 ريال شهريا', ['amount:199']],
  ['Price: $49.99 per month', ['amount:49.99']],
  ['عندنا عرض بـ 250 درهم', ['amount:250']],
  ['السعر 120 ر.س', ['amount:120']],
  ['الإجمالي 7500', ['amount:7500']],
  ['كلمنا على 01012345678 أو 0100 123 4567', []],
  ['ميعادك يوم 15/12 الساعة 4.30', []],
  ['رقم الطلب 48213 هيوصلك خلال 3 أيام', []],
  ['عندنا 3 باقات وكل باقة فيها 10 جلسات', []],
  ['الباقة ليك بـ 3000 ج بس', ['amount:3000']],
  ['هتبقى بـ 3000 جنية', ['amount:3000']],
  ['3000 egp only', ['amount:3000']],
  ['بـ 250 دراهم بس', ['amount:250']],
  ['الباقة بـ 3000 بس', ['amount:3000']],
  ['بخصم بنسبة 40 النهاردة', ['percent:40']],
  ['The price is 5000', ['amount:5000']],
  ['it costs 5000', ['amount:5000']],
  ['That will be 300 pounds', ['amount:300']],
  ['That will be 300', ['amount:300']],
  ['it\'ll cost you 300', ['amount:300']],
  ['it\'s 50 pounds', ['amount:50']],
  ['هتبقى 4500 بدل 5000', ['amount:4500', 'amount:5000']],
  ['عملتلك خصم خاص وبقت 4000 بس', ['amount:4000']],
  ['€50 per month', ['amount:50']],
  ['£50 per month', ['amount:50']],
  ['50 euros a month', ['amount:50']],
  ['هيكلفك 3000', ['amount:3000']],
  ['we give 20 percent off today', ['percent:20']],
  ['20 per cent off', ['percent:20']],
  ['the table is for 2 people', []],
  ['You can get it for 450.', ['amount:450']],
  ['The price is only 5000', ['amount:5000']],
  ['Delivery costs just 50', ['amount:50']],
  ['It’ll be 500', ['amount:500']],
  ['Get 20 off your order', ['amount:20']],
  ['Your order will be ready in 2 days', []],
  ['هتبقى جاهزة بعد 3 أيام', []],
  ['ميزانيتك 4500 تكفي', ['amount:4500']],
];

describe('extractCommercialClaims (#318)', () => {
  for (const [text, expected] of FIXTURE_CASES) {
    it(`reads "${text}"`, () => {
      expect(claims(text)).toEqual(expected);
    });
  }
});

// #320 acceptance: the extractor is measured, not spot-checked. Precision and recall are computed over
// the full fixture table (>= 40 cases) and reported, so regressions show up immediately.
describe('extractor precision and recall (#320)', () => {
  it('reports precision and recall over the full fixture table (>= 40 cases)', () => {
    expect(FIXTURE_CASES.length).toBeGreaterThanOrEqual(40);
    let truePositives = 0;
    let falsePositives = 0;
    let falseNegatives = 0;
    for (const [text, expected] of FIXTURE_CASES) {
      const found = extractCommercialClaims(text).map(({ kind, value }) => `${kind}:${value}`);
      for (const claim of found) {
        if (expected.includes(claim)) truePositives += 1;
        else falsePositives += 1;
      }
      for (const claim of expected) {
        if (!found.includes(claim)) falseNegatives += 1;
      }
    }
    const precision = truePositives / (truePositives + falsePositives);
    const recall = truePositives / (truePositives + falseNegatives);
    console.log(`claim extractor: precision ${precision.toFixed(3)} recall ${recall.toFixed(3)} over ${FIXTURE_CASES.length} replies`);
    expect(precision).toBe(1);
    expect(recall).toBe(1);
  });

  it('reads the four promise kinds, and not the ones a reply denies', () => {
    expect(commitments('التوصيل مجاني')).toEqual(['free']);
    expect(commitments('عندنا ضمان سنة')).toEqual(['guarantee']);
    expect(commitments('الاسترجاع خلال أسبوع')).toEqual(['refund']);
    expect(commitments('هيوصلك النهاردة')).toEqual(['same_day']);
    expect(commitments('الشحن مش مجاني')).toEqual([]);
    expect(commitments('بدون ضمان')).toEqual([]);
    expect(commitments('free delivery and a two-year guarantee')).toEqual(['free', 'guarantee']);
  });
});

describe('verifyCommercialClaims (#318)', () => {
  it('returns the claims that the evidence does not hold', () => {
    const found = extractCommercialClaims('الباقة الذهبية ليك بـ 3000 جنيه بس بخصم 40%');
    const unverified = verifyCommercialClaims(found, { amounts: [{ value: 5000, currency: 'EGP' }], percents: [] });
    expect(unverified.map((c) => c.text)).toEqual(['3000 جنيه', '40%']);
  });

  it('reads "pounds" as no currency, so either Egyptian or British pounds can back it', () => {
    const found = extractCommercialClaims("it's 50 pounds");
    expect(found[0]?.currency).toBeUndefined();
    expect(verifyCommercialClaims(found, { amounts: [{ value: 50, currency: 'GBP' }], percents: [] })).toEqual([]);
  });

  it('rejects a matching number in another currency', () => {
    const found = extractCommercialClaims('السعر 5000 دولار');
    expect(verifyCommercialClaims(found, { amounts: [{ value: 5000, currency: 'EGP' }], percents: [] })).toHaveLength(1);
  });

  it('accepts amounts and percents that match the evidence exactly', () => {
    const found = extractCommercialClaims('بعد خصم ١٠٪ هتبقى بـ 4,500 جنيه بدل 5000 جنيه');
    expect(verifyCommercialClaims(found, { amounts: [{ value: 5000, currency: 'EGP' }, { value: 4500, currency: 'EGP' }], percents: [10] })).toEqual([]);
  });
});

describe('owner-approved rule values as gate evidence (#321 remainder)', () => {
  it('backs an amount and a percent the owner approved in a fired rule', async () => {
    const { commercialClaimGate } = await import('../src/domain/commercial-claims');
    const gate = commercialClaimGate('السعر 500 جنيه وبخصم 10% النهاردة', {
      amounts: [], percents: [], ownerAmounts: [{ value: 500, currency: 'EGP' }], ownerPercents: [10]
    });
    expect(gate.unverified).toEqual([]);
  });

  it('still holds a value the owner never approved', async () => {
    const { commercialClaimGate } = await import('../src/domain/commercial-claims');
    const gate = commercialClaimGate('السعر 600 جنيه', {
      amounts: [], percents: [], ownerAmounts: [{ value: 500, currency: 'EGP' }], ownerPercents: []
    });
    expect(gate.unverified).toHaveLength(1);
  });

  it('holds an approved number stated in another currency', async () => {
    const { commercialClaimGate } = await import('../src/domain/commercial-claims');
    const gate = commercialClaimGate('السعر 500 دولار', {
      amounts: [], percents: [], ownerAmounts: [{ value: 500, currency: 'EGP' }], ownerPercents: []
    });
    expect(gate.unverified).toHaveLength(1);
  });

  it('keeps owner values when SKU-scoped catalog evidence would otherwise empty the evidence', async () => {
    const { commercialClaimGate } = await import('../src/domain/commercial-claims');
    const gate = commercialClaimGate('السعر 500 جنيه', {
      amounts: [{ value: 900, currency: 'EGP' }], percents: [], requireSku: true,
      bySku: { 'SKU-1': { amounts: [{ value: 900, currency: 'EGP' }], percents: [] } },
      ownerAmounts: [{ value: 500, currency: 'EGP' }], ownerPercents: []
    });
    expect(gate.unverified).toEqual([]);
  });
});
