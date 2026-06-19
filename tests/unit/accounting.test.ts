import { describe, expect, it } from "vitest";

import {
  applyFunding,
  closePosition,
  liquidatePosition,
  openPosition,
  valuePosition,
} from "@/domain/accounting";

describe("perpetual accounting", () => {
  it("opens a 5x long and charges 5 bps", () => {
    const result = openPosition({ side: "long", margin: "200", leverage: 5, mark: "100" });
    expect(result).toMatchObject({ quantity: "10", openingFee: "0.5", cashRequired: "200.5" });
  });

  it("marks a short profit without floating point drift", () => {
    const result = valuePosition({
      side: "short", quantity: "0.3", entryPrice: "100", initialMargin: "10",
      cumulativeFunding: "0", mark: "90",
    });
    expect(result.unrealizedPnl).toBe("3");
    expect(result.equity).toBe("13");
  });

  it("charges positive funding to longs and credits shorts", () => {
    const long = applyFunding({ side: "long", quantity: "2", mark: "100", cumulativeFunding: "0", hourlyFundingRate: "0.001" });
    const short = applyFunding({ side: "short", quantity: "2", mark: "100", cumulativeFunding: "0", hourlyFundingRate: "0.001" });
    expect(long).toMatchObject({ fundingPayment: "0.2", cumulativeFunding: "0.2" });
    expect(short).toMatchObject({ fundingPayment: "-0.2", cumulativeFunding: "-0.2" });
  });

  it("realizes PnL and deducts the closing fee", () => {
    const result = closePosition({
      side: "long", quantity: "2", entryPrice: "100", initialMargin: "50",
      cumulativeFunding: "1", mark: "110",
    });
    expect(result).toMatchObject({ closingFee: "0.11", realizedPnl: "18.89", cashReturned: "68.89" });
  });

  it("liquidates at equality with maintenance and caps its penalty", () => {
    const result = liquidatePosition({
      side: "long", quantity: "20", entryPrice: "100", initialMargin: "100",
      cumulativeFunding: "0", mark: "100",
    });
    expect(result.shouldLiquidate).toBe(true);
    expect(result).toMatchObject({
      maintenanceMargin: "100", liquidationPenalty: "20", cashReturned: "79",
      realizedPnl: "-21", cumulativeFunding: "0",
    });

    const deeplyUnderwater = liquidatePosition({
      side: "long", quantity: "1", entryPrice: "100", initialMargin: "5",
      cumulativeFunding: "0", mark: "95.02",
    });
    expect(deeplyUnderwater.liquidationPenalty).toBe("0.02");
    expect(deeplyUnderwater.cashReturned).toBe("0");
  });
});
