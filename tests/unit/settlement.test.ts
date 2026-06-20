import { describe, expect, it } from "vitest";

import { settleDecision } from "@/domain/settlement";
import type { Decision, Portfolio, SettlementContext, Snapshot } from "@/domain/types";

const basePortfolio: Portfolio = { cash: "1000", positions: [] };
const snapshot: Snapshot = {
  markets: { ETH: { mark: "100" }, BTC: { mark: "50000" }, SOL: { mark: "20" } },
};
const context: SettlementContext = { matchFighterId: "fighter-a", tickId: "tick-1" };
const settle = (portfolio: Portfolio, marketSnapshot: Snapshot, decision: Decision, identity = context) =>
  settleDecision(portfolio, marketSnapshot, decision, identity);

describe("decision settlement", () => {
  it("rejects when quantization lowers actual margin below the minimum", () => {
    const result = settle(basePortfolio, { markets: { BTC: { mark: "333", sizeDecimals: 2 } } }, {
      orders: [{ action: "open", market: "BTC", side: "long", margin_usd: 10, leverage: 2 }], reasoning: "x", trashtalk: "x",
    });
    expect(result.rejections).toEqual([{ orderIndex: 0, market: "BTC", code: "MINIMUM_MARGIN" }]);
    expect(result.portfolio).toEqual(basePortfolio);
    expect(result.accountEvents).toEqual([]);
  });

  it("accepts quantized actual margin exactly at the minimum", () => {
    const result = settle(basePortfolio, { markets: { BTC: { mark: "200", sizeDecimals: 2 } } }, {
      orders: [{ action: "open", market: "BTC", side: "long", margin_usd: 10, leverage: 2 }], reasoning: "x", trashtalk: "x",
    });
    expect(result.rejections).toEqual([]);
    expect(result.portfolio.positions[0]).toMatchObject({ quantity: "0.1", initialMargin: "10" });
    expect(result.accountEvents[0].metadata).toMatchObject({ notional: "20", margin: "10", openingFee: "0.01" });
  });

  it("uses quantized actual economics for cash and concentration limits", () => {
    const marketSnapshot: Snapshot = { markets: {
      BTC: { mark: "333", sizeDecimals: 2 },
      ETH: { mark: "100" },
      SOL: { mark: "100" },
    } };
    const order = { action: "open" as const, market: "BTC", side: "long" as const, margin_usd: 35.1, leverage: 2 };

    const cash = settle({
      cash: "35",
      positions: [
        { id: "eth", market: "ETH", side: "long", quantity: "2", entryPrice: "50", initialMargin: "100", leverage: 1, cumulativeFunding: "0" },
      ],
    }, marketSnapshot, { orders: [order], reasoning: "", trashtalk: "" });
    expect(cash.rejections).toEqual([]);
    expect(cash.portfolio.cash).toBe("0.000035");

    const concentration = settle({ cash: "100", positions: [] }, marketSnapshot, { orders: [order], reasoning: "", trashtalk: "" });
    expect(concentration.rejections).toEqual([]);
    expect(concentration.portfolio.positions[0].initialMargin).toBe("34.965");

    const committed = settle({
      cash: "235",
      positions: [
        { id: "eth", market: "ETH", side: "long", quantity: "4", entryPrice: "100", initialMargin: "400", leverage: 1, cumulativeFunding: "0" },
        { id: "sol", market: "SOL", side: "long", quantity: "3.65", entryPrice: "100", initialMargin: "365", leverage: 1, cumulativeFunding: "0" },
      ],
    }, marketSnapshot, { orders: [order], reasoning: "", trashtalk: "" });
    expect(committed.rejections).toEqual([]);
    expect(committed.portfolio.positions.at(-1)?.initialMargin).toBe("34.965");
  });

  it("rejects an order whose quantity rounds to zero", () => {
    const result = settle(basePortfolio, { markets: { BTC: { mark: "100000", sizeDecimals: 0 } } }, {
      orders: [{ action: "open", market: "BTC", side: "long", margin_usd: 10, leverage: 1 }], reasoning: "x", trashtalk: "x",
    });
    expect(result.rejections[0].code).toBe("QUANTITY_ROUNDS_TO_ZERO");
  });
  it("rejects every order after the second without applying it", () => {
    const result = settle(basePortfolio, snapshot, {
      orders: [
        { action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 1 },
        { action: "open", market: "BTC", side: "long", margin_usd: 100, leverage: 1 },
        { action: "open", market: "SOL", side: "long", margin_usd: 100, leverage: 1 },
      ], reasoning: "", trashtalk: "",
    });
    expect(result.fills.map((fill) => fill.market)).toEqual(["ETH", "BTC"]);
    expect(result.rejections).toContainEqual({ orderIndex: 2, market: "SOL", code: "ORDER_LIMIT" });
    expect(result.portfolio.positions.map((position) => position.market)).toEqual(["ETH", "BTC"]);
  });

  it("namespaces valid deterministic UUIDs and event keys by settlement identity", () => {
    const decision: Decision = {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 1 }], reasoning: "", trashtalk: "",
    };
    const first = settle(basePortfolio, snapshot, decision, { matchFighterId: "fighter-a", tickId: "tick-1" });
    const second = settle(basePortfolio, snapshot, decision, { matchFighterId: "fighter-b", tickId: "tick-1" });
    const laterTick = settle(basePortfolio, snapshot, decision, { matchFighterId: "fighter-a", tickId: "tick-2" });
    expect(first.portfolio.positions[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first.portfolio.positions[0].id).not.toBe(second.portfolio.positions[0].id);
    expect(first.portfolio.positions[0].id).not.toBe(laterTick.portfolio.positions[0].id);
    expect(first.accountEvents[0].idempotencyKey).not.toBe(second.accountEvents[0].idempotencyKey);
    expect(first.accountEvents[0].idempotencyKey).toContain("fighter-a:tick-1");
  });
  it("rejects leverage above 5 without changing the portfolio", () => {
    const result = settle(basePortfolio, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 6 }],
      reasoning: "maximum conviction", trashtalk: "watch this",
    });
    expect(result.rejections[0].code).toBe("LEVERAGE_LIMIT");
    expect(result.portfolio).toEqual(basePortfolio);
  });

  it("fills a valid close before evaluating the next open", () => {
    const portfolioWithEth = settle(basePortfolio, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 300, leverage: 2 }],
      reasoning: "", trashtalk: "",
    }).portfolio;
    const result = settle(portfolioWithEth, snapshot, {
      orders: [
        { action: "close", market: "ETH" },
        { action: "open", market: "BTC", side: "short", margin_usd: 100, leverage: 2 },
      ], reasoning: "rotate", trashtalk: "adaptation",
    });
    expect(result.fills.map((fill) => fill.market)).toEqual(["ETH", "BTC"]);
  });

  it.each([
    [{ action: "open", market: "DOGE", side: "long", margin_usd: 10, leverage: 1 }, "MARKET_NOT_ELIGIBLE"],
    [{ action: "open", market: "ETH", side: "long", margin_usd: 9, leverage: 1 }, "MINIMUM_MARGIN"],
    [{ action: "open", market: "ETH", side: "long", margin_usd: 351, leverage: 1 }, "SINGLE_POSITION_MARGIN_LIMIT"],
    [{ action: "open", market: "ETH", side: "long", margin_usd: 1000, leverage: 1 }, "INSUFFICIENT_CASH"],
  ] as const)("rejects an invalid open with %s", (order, code) => {
    const result = settle(basePortfolio, snapshot, { orders: [order], reasoning: "", trashtalk: "" });
    expect(result.rejections[0].code).toBe(code);
    expect(result.portfolio).toEqual(basePortfolio);
  });

  it("prevents duplicate positions and same-tick reversals", () => {
    const opened = settle(basePortfolio, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 2 }],
      reasoning: "", trashtalk: "",
    }).portfolio;
    expect(settle(opened, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 10, leverage: 1 }], reasoning: "", trashtalk: "",
    }).rejections[0].code).toBe("POSITION_EXISTS");
    expect(settle(opened, snapshot, {
      orders: [
        { action: "close", market: "ETH" },
        { action: "open", market: "ETH", side: "short", margin_usd: 10, leverage: 1 },
      ], reasoning: "", trashtalk: "",
    }).rejections[0].code).toBe("SAME_TICK_REVERSAL");
  });

  it("assigns a fresh position and event key when a market is reopened later", () => {
    const first = settle(basePortfolio, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 2 }], reasoning: "", trashtalk: "",
    });
    const closed = settle(first.portfolio, snapshot, {
      orders: [{ action: "close", market: "ETH" }], reasoning: "", trashtalk: "",
    });
    const reopened = settle(closed.portfolio, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "short", margin_usd: 100, leverage: 2 }], reasoning: "", trashtalk: "",
    });
    expect(reopened.portfolio.positions[0].id).not.toBe(first.portfolio.positions[0].id);
    expect(reopened.accountEvents[0].idempotencyKey).not.toBe(first.accountEvents[0].idempotencyKey);
  });

  it("rejects opens on the final tick and force closes remaining positions", () => {
    const opened = settle(basePortfolio, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 2 }], reasoning: "", trashtalk: "",
    }).portfolio;
    const result = settle(opened, { ...snapshot, final: true }, {
      orders: [{ action: "open", market: "BTC", side: "long", margin_usd: 10, leverage: 1 }], reasoning: "", trashtalk: "",
    });
    expect(result.rejections[0].code).toBe("MATCH_ENDING");
    expect(result.portfolio.positions).toEqual([]);
    expect(result.accountEvents.some((event) => event.type === "final_settlement")).toBe(true);
  });
});
