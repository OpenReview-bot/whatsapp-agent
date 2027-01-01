import { expect, test } from "bun:test";
import { parseFounderSections } from "../src/copy/parse-founder";
const source = await Bun.file(
  new URL("../src/copy/founder.md", import.meta.url),
).text();
test("founder copy has all sections and original commercial terms", () => {
  const sections = parseFounderSections(source).map(([key]) => key);
  expect(sections).toHaveLength(38);
  expect(new Set(sections).size).toBe(sections.length);
  for (const key of [
    "hero",
    "story",
    "costs",
    "privacy",
    "intelligence",
    "alt1",
    "alt2",
    "alt3",
    "alt4",
    "voice",
    "campaigns",
    "qr",
    "api",
    "engineering",
    "partner",
    ...Array.from({ length: 8 }, (_, j) => "q" + (j + 1)),
    "plan1",
    "plan2",
    "plan3",
    "google",
  ]) {
    expect(sections).toContain(key);
  }
  for (const value of [
    "6 شهور كاملة",
    "12,000$",
    "[MEME_SLOT]",
    "6,500 ج.م / شهر",
    "1,250 ر.س / شهر",
    "25,000 ج.م",
    "85,000 – 120,000 ج.م",
    "45,000 ر.س",
    "300 ج.م / شهرياً",
    "https://www.wati.io/pricing/",
    "https://respond.io/pricing/",
    "https://www.rasayel.io/pricing",
  ]) {
    expect(source).toContain(value);
  }
});
