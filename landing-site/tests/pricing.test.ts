import { describe, expect, test } from "bun:test";
import {
  COMMERCIAL_FAQ,
  COMPARISON_ROWS,
  DEFAULT_CALCULATOR_INPUTS,
  MARKETS,
  buildWhatsAppHref,
  calculateRoi,
  formatCurrency,
  resolveWhatsAppContactNumber,
} from "../src/data/pricing";

describe("B2B pricing configuration", () => {
  test("maintains exact 12-month Rent-to-Own savings vs Flexible decoy in EG and GCC", () => {
    expect(MARKETS.EG.partnership.setupFee).toBe(0);
    expect(MARKETS.EG.partnership.crossedOutSetupAnchor).toBe(25000);
    expect(MARKETS.EG.partnership.monthlyRetainer * 12).toBe(78000);
    expect(MARKETS.EG.flexible.setupFee + MARKETS.EG.flexible.monthlyRetainer * 12).toBe(85000);
    expect(MARKETS.EG.flexible.total12MonthCost - MARKETS.EG.partnership.total12MonthCost).toBe(
      MARKETS.EG.partnership.savingsVsFlexible,
    );

    expect(MARKETS.GCC.partnership.setupFee).toBe(0);
    expect(MARKETS.GCC.partnership.crossedOutSetupAnchor).toBe(5000);
    expect(MARKETS.GCC.partnership.monthlyRetainer * 12).toBe(15000);
    expect(MARKETS.GCC.flexible.setupFee + MARKETS.GCC.flexible.monthlyRetainer * 12).toBe(17000);
    expect(MARKETS.GCC.flexible.total12MonthCost - MARKETS.GCC.partnership.total12MonthCost).toBe(
      MARKETS.GCC.partnership.savingsVsFlexible,
    );
  });

  test("computes positive annual savings vs SaaS competitors for default inputs", () => {
    const egRoi = calculateRoi(DEFAULT_CALCULATOR_INPUTS, "EG");
    const gccRoi = calculateRoi(DEFAULT_CALCULATOR_INPUTS, "GCC");

    expect(egRoi.items).toHaveLength(4);
    expect(egRoi.items[0]?.id).toBe("fable");
    expect(egRoi.estimatedAnnualSavings).toBeGreaterThan(0);
    expect(gccRoi.estimatedAnnualSavings).toBeGreaterThan(0);
    expect(egRoi.fableInfraMonthlyUsd).toBeGreaterThan(10);
  });

  test("scales SaaS costs upward as team size and MAC increase while Fable retainer stays fixed", () => {
    const small = calculateRoi(
      { teamSize: 3, monthlyActiveContacts: 1000, monthlyAiReplies: 5000 },
      "GCC",
    );
    const large = calculateRoi(
      { teamSize: 15, monthlyActiveContacts: 12000, monthlyAiReplies: 30000 },
      "GCC",
    );

    expect(large.averageSaasAnnualLocal).toBeGreaterThan(small.averageSaasAnnualLocal);
    expect(large.estimatedAnnualSavings).toBeGreaterThan(small.estimatedAnnualSavings);
  });

  test("includes all 8 comparison dimensions, 4 commercial FAQ items, and localized Vertex AI launch bonus", () => {
    expect(COMPARISON_ROWS).toHaveLength(8);
    expect(COMMERCIAL_FAQ).toHaveLength(4);
    expect(MARKETS.EG.vertexBonus.usdAmount).toBe(300);
    expect(MARKETS.EG.vertexBonus.localEquivalent.ar).toContain("15,000");
    expect(MARKETS.GCC.vertexBonus.localEquivalent.ar).toContain("1,125");
    expect(MARKETS.EG.vertexBonus.legalFootnote.en).toContain("Google Cloud");
  });

  test("builds structured WhatsApp CTA URLs with market, tier, and adjusted calculator inputs", () => {
    const href = buildWhatsAppHref({
      locale: "en",
      marketId: "GCC",
      tierName: "Ownership & Agency Buyout",
      buyoutMode: "agency",
      calculatorInputs: { teamSize: 12, monthlyActiveContacts: 8000, monthlyAiReplies: 25000 },
      calculatorAdjusted: true,
      estimatedAnnualSavings: 22500,
    });

    const decoded = decodeURIComponent(href);
    expect(decoded).toContain("GCC");
    expect(decoded).toContain("Agency White-Label");
    expect(decoded).toContain("12 agents");
    expect(decoded).toContain("8,000");
    expect(decoded).toContain("25,000");
    expect(formatCurrency(15000, MARKETS.GCC, "en")).toBe("15,000 SAR");
    expect(resolveWhatsAppContactNumber("+966 55 123 4567")).toBe("966551234567");
    expect(resolveWhatsAppContactNumber("invalid")).toBe("201000000000");
  });
});
