import { describe, expect, it } from "vitest";

import { settleDecision } from "@/domain/settlement";
import type { Portfolio, Snapshot } from "@/domain/types";

const basePortfolio: Portfolio = { cash: "1000", positions: [] };
const snapshot: Snapshot = {
  markets: { ETH: { mark: "100" }, BTC: { mark: "50000" }, SOL: { mark: "20" } },
};

describe("decision settlement", () => {
  it("rejects leverage above 5 without changing the portfolio", () => {
    const result = settleDecision(basePortfolio, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 6 }],
      reasoning: "maximum conviction", trashtalk: "watch this",
    });
    expect(result.rejections[0].code).toBe("LEVERAGE_LIMIT");
    expect(result.portfolio).toEqual(basePortfolio);
  });

  it("fills a valid close before evaluating the next open", () => {
    const portfolioWithEth = settleDecision(basePortfolio, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 300, leverage: 2 }],
      reasoning: "", trashtalk: "",
    }).portfolio;
    const result = settleDecision(portfolioWithEth, snapshot, {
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
    const result = settleDecision(basePortfolio, snapshot, { orders: [order], reasoning: "", trashtalk: "" });
    expect(result.rejections[0].code).toBe(code);
    expect(result.portfolio).toEqual(basePortfolio);
  });

  it("prevents duplicate positions and same-tick reversals", () => {
    const opened = settleDecision(basePortfolio, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 2 }],
      reasoning: "", trashtalk: "",
    }).portfolio;
    expect(settleDecision(opened, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 10, leverage: 1 }], reasoning: "", trashtalk: "",
    }).rejections[0].code).toBe("POSITION_EXISTS");
    expect(settleDecision(opened, snapshot, {
      orders: [
        { action: "close", market: "ETH" },
        { action: "open", market: "ETH", side: "short", margin_usd: 10, leverage: 1 },
      ], reasoning: "", trashtalk: "",
    }).rejections[0].code).toBe("SAME_TICK_REVERSAL");
  });

  it("assigns a fresh position and event key when a market is reopened later", () => {
    const first = settleDecision(basePortfolio, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 2 }], reasoning: "", trashtalk: "",
    });
    const closed = settleDecision(first.portfolio, snapshot, {
      orders: [{ action: "close", market: "ETH" }], reasoning: "", trashtalk: "",
    });
    const reopened = settleDecision(closed.portfolio, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "short", margin_usd: 100, leverage: 2 }], reasoning: "", trashtalk: "",
    });
    expect(reopened.portfolio.positions[0].id).not.toBe(first.portfolio.positions[0].id);
    expect(reopened.accountEvents[0].idempotencyKey).not.toBe(first.accountEvents[0].idempotencyKey);
  });

  it("rejects opens on the final tick and force closes remaining positions", () => {
    const opened = settleDecision(basePortfolio, snapshot, {
      orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 2 }], reasoning: "", trashtalk: "",
    }).portfolio;
    const result = settleDecision(opened, { ...snapshot, final: true }, {
      orders: [{ action: "open", market: "BTC", side: "long", margin_usd: 10, leverage: 1 }], reasoning: "", trashtalk: "",
    });
    expect(result.rejections[0].code).toBe("MATCH_ENDING");
    expect(result.portfolio.positions).toEqual([]);
    expect(result.accountEvents.some((event) => event.type === "final_settlement")).toBe(true);
  });
});
