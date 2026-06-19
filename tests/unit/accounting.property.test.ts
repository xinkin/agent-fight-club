import { describe, expect, it } from "vitest";

import { D } from "@/domain/decimal";
import { replayAccountEvents, settleDecision } from "@/domain/settlement";
import type { Portfolio, Snapshot } from "@/domain/types";

const markets = Object.fromEntries(
  ["BTC", "ETH", "SOL", "AVAX", "HYPE"].map((market) => [market, { mark: "100", fundingRate: "0.001" }]),
);
const snapshot: Snapshot = { markets };

describe("accounting invariants", () => {
  it.each(["0.01", "1", "999.999999", "1000000"])("never returns negative cash for margin %s", (cash) => {
    const result = settleDecision({ cash, positions: [] }, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: cash, leverage: 5 }],
      reasoning: "", trashtalk: "",
    });
    expect(D(result.portfolio.cash).gte(0)).toBe(true);
    expect(result.portfolio.positions.length).toBeLessThanOrEqual(4);
  });

  it("applies a position/hour funding key only once", () => {
    const opened = settleDecision({ cash: "1000", positions: [] }, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 2 }], reasoning: "", trashtalk: "",
    }).portfolio;
    const hourly = { ...snapshot, fundingHour: "2026-06-19T10:00:00Z" };
    const first = settleDecision(opened, hourly, { orders: [], reasoning: "", trashtalk: "" });
    const retry = settleDecision(first.portfolio, hourly, { orders: [], reasoning: "", trashtalk: "" });
    expect(first.accountEvents.filter((event) => event.type === "funding")).toHaveLength(1);
    expect(retry.accountEvents.filter((event) => event.type === "funding")).toHaveLength(0);
    expect(retry.portfolio).toEqual(first.portfolio);
  });

  it("liquidates before considering fighter orders", () => {
    const portfolio: Portfolio = {
      cash: "900",
      positions: [{ id: "p1", market: "ETH", side: "long", quantity: "10", entryPrice: "100", initialMargin: "100", leverage: 10, cumulativeFunding: "0" }],
    };
    const result = settleDecision(portfolio, { markets: { ...markets, ETH: { mark: "90" } } }, {
      orders: [{ action: "open", market: "ETH", side: "short", margin_usd: 10, leverage: 1 }], reasoning: "", trashtalk: "",
    });
    expect(result.fills[0].action).toBe("liquidate");
    expect(result.rejections[0].code).toBe("SAME_TICK_REVERSAL");
    expect(result.accountEvents[0].metadata).toMatchObject({
      closingFee: "0.45", liquidationPenalty: "0", cashReturned: "0",
    });
  });

  it("records opening fee and margin components in its audit event", () => {
    const result = settleDecision({ cash: "1000", positions: [] }, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 2 }], reasoning: "", trashtalk: "",
    });
    expect(result.accountEvents[0].metadata).toMatchObject({ margin: "100", openingFee: "0.1", notional: "200" });
  });

  it("enforces total committed margin and the four-position maximum", () => {
    const position = (market: string, margin: string) => ({
      id: market, market, side: "long" as const, quantity: D(margin).div(100).toString(), entryPrice: "100", initialMargin: margin,
      leverage: 1, cumulativeFunding: "0",
    });
    const committed = settleDecision({ cash: "300", positions: [position("BTC", "350"), position("ETH", "350")] }, snapshot, {
      orders: [{ action: "open", market: "SOL", side: "long", margin_usd: 101, leverage: 1 }], reasoning: "", trashtalk: "",
    });
    expect(committed.rejections[0].code).toBe("COMMITTED_MARGIN_LIMIT");

    const capped = settleDecision({
      cash: "600", positions: [position("BTC", "100"), position("ETH", "100"), position("SOL", "100"), position("AVAX", "100")],
    }, snapshot, {
      orders: [{ action: "open", market: "HYPE", side: "long", margin_usd: 10, leverage: 1 }], reasoning: "", trashtalk: "",
    });
    expect(capped.rejections[0].code).toBe("POSITION_LIMIT");
  });

  it("replays financial events to the same portfolio projection", () => {
    const initial: Portfolio = { cash: "1000", positions: [] };
    const opened = settleDecision(initial, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "short", margin_usd: 100, leverage: 2 }], reasoning: "", trashtalk: "",
    });
    const closed = settleDecision(opened.portfolio, snapshot, {
      orders: [{ action: "close", market: "ETH" }], reasoning: "", trashtalk: "",
    });
    expect(replayAccountEvents(initial, [...opened.accountEvents, ...closed.accountEvents])).toEqual(closed.portfolio);
  });
});
