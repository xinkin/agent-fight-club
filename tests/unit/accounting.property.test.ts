import { describe, expect, it } from "vitest";

import { D } from "@/domain/decimal";
import { replayAccountEvents, settleDecision } from "@/domain/settlement";
import type { Decision, Portfolio, SettlementContext, Snapshot } from "@/domain/types";

const markets = Object.fromEntries(
  ["BTC", "ETH", "SOL", "AVAX", "HYPE"].map((market) => [market, { mark: "100", fundingRate: "0.001" }]),
);
const snapshot: Snapshot = { markets };
const context: SettlementContext = { matchFighterId: "fighter-a", tickId: "tick-1" };
const settle = (portfolio: Portfolio, marketSnapshot: Snapshot, decision: Decision, identity = context) =>
  settleDecision(portfolio, marketSnapshot, decision, identity);

describe("accounting invariants", () => {
  it("accepts an open whose fee leaves exactly zero cash", () => {
    const result = settle({
      cash: "10.005",
      positions: [{
        id: "00000000-0000-5000-8000-000000000001", market: "BTC", side: "long", quantity: "1",
        entryPrice: "50", initialMargin: "50", leverage: 1, cumulativeFunding: "0",
      }],
    }, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: "10", leverage: 1 }], reasoning: "", trashtalk: "",
    });
    expect(result.rejections).toEqual([]);
    expect(result.portfolio.cash).toBe("0");
  });

  it("normalizes equivalent timestamps to one UTC funding hour and rejects invalid timestamps", () => {
    const opened = settle({ cash: "1000", positions: [] }, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 2 }], reasoning: "", trashtalk: "",
    }).portfolio;
    const first = settle(opened, { ...snapshot, fundingHour: "2026-06-19T10:05:00Z" }, { orders: [], reasoning: "", trashtalk: "" }, {
      matchFighterId: "fighter-a", tickId: "tick-2",
    });
    const equivalent = settle(first.portfolio, { ...snapshot, fundingHour: "2026-06-19T15:45:00+05:30" }, { orders: [], reasoning: "", trashtalk: "" }, {
      matchFighterId: "fighter-a", tickId: "tick-3",
    });
    const invalid = settle(equivalent.portfolio, { ...snapshot, fundingHour: "not-a-timestamp" }, { orders: [], reasoning: "", trashtalk: "" }, {
      matchFighterId: "fighter-a", tickId: "tick-4",
    });
    expect(first.accountEvents[0].metadata.fundingHour).toBe("2026-06-19T10:00:00.000Z");
    expect(equivalent.accountEvents).toEqual([]);
    expect(invalid.rejections).toContainEqual({ orderIndex: -1, market: "*", code: "INVALID_FUNDING_HOUR" });
    expect(invalid.portfolio).toEqual(equivalent.portfolio);
  });
  it.each(["0.01", "1", "999.999999", "1000000"])("never returns negative cash for margin %s", (cash) => {
    const result = settle({ cash, positions: [] }, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: cash, leverage: 5 }],
      reasoning: "", trashtalk: "",
    });
    expect(D(result.portfolio.cash).gte(0)).toBe(true);
    expect(result.portfolio.positions.length).toBeLessThanOrEqual(4);
  });

  it("applies a position/hour funding key only once", () => {
    const opened = settle({ cash: "1000", positions: [] }, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 2 }], reasoning: "", trashtalk: "",
    }).portfolio;
    const hourly = { ...snapshot, fundingHour: "2026-06-19T10:00:00Z" };
    const first = settle(opened, hourly, { orders: [], reasoning: "", trashtalk: "" });
    const retry = settle(first.portfolio, hourly, { orders: [], reasoning: "", trashtalk: "" });
    expect(first.accountEvents.filter((event) => event.type === "funding")).toHaveLength(1);
    expect(retry.accountEvents.filter((event) => event.type === "funding")).toHaveLength(0);
    expect(retry.portfolio).toEqual(first.portfolio);
  });

  it("liquidates before considering fighter orders", () => {
    const portfolio: Portfolio = {
      cash: "900",
      positions: [{ id: "00000000-0000-5000-8000-000000000001", market: "ETH", side: "long", quantity: "5", entryPrice: "100", initialMargin: "100", leverage: 5, cumulativeFunding: "0" }],
    };
    const result = settle(portfolio, { markets: { ...markets, ETH: { mark: "80" } } }, {
      orders: [{ action: "open", market: "ETH", side: "short", margin_usd: 10, leverage: 1 }], reasoning: "", trashtalk: "",
    });
    expect(result.fills[0].action).toBe("liquidate");
    expect(result.rejections[0].code).toBe("SAME_TICK_REVERSAL");
    expect(result.accountEvents[0].metadata).toMatchObject({
      closingFee: "0.2", liquidationPenalty: "0", cashReturned: "0",
      realizedPnl: "-100.2", cumulativeFunding: "0",
    });
  });

  it("records opening fee and margin components in its audit event", () => {
    const result = settle({ cash: "1000", positions: [] }, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 2 }], reasoning: "", trashtalk: "",
    });
    expect(result.accountEvents[0].metadata).toMatchObject({ margin: "100", openingFee: "0.1", notional: "200" });
  });

  it("enforces total committed margin and the four-position maximum", () => {
    const position = (market: string, margin: string) => ({
      id: market, market, side: "long" as const, quantity: D(margin).div(100).toString(), entryPrice: "100", initialMargin: margin,
      leverage: 1, cumulativeFunding: "0",
    });
    const committed = settle({ cash: "300", positions: [position("BTC", "350"), position("ETH", "350")] }, snapshot, {
      orders: [{ action: "open", market: "SOL", side: "long", margin_usd: 101, leverage: 1 }], reasoning: "", trashtalk: "",
    });
    expect(committed.rejections[0].code).toBe("COMMITTED_MARGIN_LIMIT");

    const capped = settle({
      cash: "600", positions: [position("BTC", "100"), position("ETH", "100"), position("SOL", "100"), position("AVAX", "100")],
    }, snapshot, {
      orders: [{ action: "open", market: "HYPE", side: "long", margin_usd: 10, leverage: 1 }], reasoning: "", trashtalk: "",
    });
    expect(capped.rejections[0].code).toBe("POSITION_LIMIT");
  });

  it("replays funding, liquidation, and final settlement to the same portfolio projection", () => {
    const initial: Portfolio = { cash: "1000", positions: [] };
    const opened = settle(initial, snapshot, {
      orders: [
        { action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 5 },
        { action: "open", market: "SOL", side: "short", margin_usd: 100, leverage: 2 },
      ], reasoning: "", trashtalk: "",
    }, { matchFighterId: "fighter-a", tickId: "tick-open" });
    const fundedAndLiquidated = settle(opened.portfolio, {
      markets: { ...markets, ETH: { mark: "80", fundingRate: "0.001" } }, fundingHour: "2026-06-19T10:15:00Z",
    }, { orders: [], reasoning: "", trashtalk: "" }, { matchFighterId: "fighter-a", tickId: "tick-risk" });
    const finalized = settle(fundedAndLiquidated.portfolio, { ...snapshot, final: true }, {
      orders: [], reasoning: "", trashtalk: "",
    }, { matchFighterId: "fighter-a", tickId: "tick-final" });
    const events = [...opened.accountEvents, ...fundedAndLiquidated.accountEvents, ...finalized.accountEvents];
    expect(events.map((event) => event.type)).toEqual([
      "position_opened", "position_opened", "funding", "funding", "liquidation", "final_settlement",
    ]);
    expect(replayAccountEvents(initial, events)).toEqual(finalized.portfolio);
  });
});
