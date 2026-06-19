import { describe, expect, it } from "vitest";
import { fighterDecisionSchema } from "@/domain/decision";

const open = {
  action: "open" as const,
  market: "ETH",
  side: "long" as const,
  margin_usd: 100,
  leverage: 3,
};

describe("fighterDecisionSchema", () => {
  it("accepts zero to two exact orders", () => {
    expect(fighterDecisionSchema.parse({
      orders: [],
      reasoning: "wait",
      trashtalk: "patience",
    })).toBeTruthy();

    expect(fighterDecisionSchema.parse({
      orders: [open, { action: "close", market: "BTC" }],
      reasoning: "rotate",
      trashtalk: "keep up",
    }).orders).toHaveLength(2);
  });

  it("rejects extra fields and a third order", () => {
    expect(() => fighterDecisionSchema.parse({
      orders: [open, open, open],
      reasoning: "go",
      trashtalk: "go",
      hidden: "no",
    })).toThrow();

    expect(() => fighterDecisionSchema.parse({
      orders: [{ ...open, hidden: "no" }],
      reasoning: "go",
      trashtalk: "go",
    })).toThrow();
  });

  it("enforces order values and public text limits", () => {
    expect(() => fighterDecisionSchema.parse({
      orders: [{ ...open, leverage: 6 }],
      reasoning: "go",
      trashtalk: "go",
    })).toThrow();
    expect(() => fighterDecisionSchema.parse({
      orders: [{ ...open, margin_usd: 0 }],
      reasoning: "go",
      trashtalk: "go",
    })).toThrow();
    expect(() => fighterDecisionSchema.parse({
      orders: [],
      reasoning: "x".repeat(401),
      trashtalk: "x".repeat(181),
    })).toThrow();
  });
});
