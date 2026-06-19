import candlesFixture from "@/../tests/fixtures/hyperliquid/candles.json";
import contextsFixture from "@/../tests/fixtures/hyperliquid/meta-and-contexts.json";
import {
  HyperliquidClient,
  normalizeCandles,
  normalizeMetaAndAssetContexts,
  selectMatchMarkets,
  type MarketContext,
} from "@/services/hyperliquid";
import { describe, expect, it, vi } from "vitest";

describe("Hyperliquid market data", () => {
  it("normalizes active perp contexts and excludes unusable markets", () => {
    const result = normalizeMetaAndAssetContexts(contextsFixture);

    expect(result).toEqual([
      {
        market: "BTC", mark: "104250.25", dayVolume: "2000000.50", openInterest: "12500.75",
        fundingRate: "0.0000125", sizeDecimals: 5, delisted: false,
      },
      {
        market: "ETH", mark: "2525.5", dayVolume: "1500000", openInterest: "92500",
        fundingRate: "-0.000004", sizeDecimals: 4, delisted: false,
      },
    ]);
    expect(Object.values(result[0]).filter((value) => typeof value === "number")).toEqual([5]);
  });

  it("runtime-validates malformed metadata instead of coercing it", () => {
    const malformed = structuredClone(contextsFixture) as unknown as [unknown, Array<Record<string, unknown>>];
    malformed[1][0].markPx = 104250.25;

    expect(() => normalizeMetaAndAssetContexts(malformed)).toThrow(/markPx/);
  });

  it("normalizes validated candle financial fields as strings", () => {
    expect(normalizeCandles(candlesFixture)[0]).toEqual({
      startTime: 1781841600000,
      endTime: 1781843399999,
      market: "BTC",
      interval: "30m",
      open: "100",
      close: "101",
      high: "102",
      low: "99",
      volume: "25.5",
      trades: 42,
    });
  });

  it("freezes BTC, ETH, and the next 18 markets by descending day volume", () => {
    const contexts = Array.from({ length: 25 }, (_, index): MarketContext => ({
      market: index === 23 ? "BTC" : index === 24 ? "ETH" : `M${String(index).padStart(2, "0")}`,
      mark: "1", dayVolume: String(index < 2 ? 100 : index), openInterest: "1", fundingRate: null,
      sizeDecimals: 2, delisted: false,
    }));

    const roster = selectMatchMarkets(contexts);
    expect(roster).toHaveLength(20);
    expect(roster.map(({ market }) => market)).toEqual(expect.arrayContaining(["BTC", "ETH"]));
    expect(roster).toEqual(selectMatchMarkets([...contexts].reverse()));
  });

  it("breaks equal-volume roster ties alphabetically", () => {
    const context = (market: string): MarketContext => ({
      market, mark: "1", dayVolume: "10", openInterest: "1", fundingRate: null, sizeDecimals: 2, delisted: false,
    });
    const contexts = [context("BTC"), context("ETH"), ..."ZYXWVUTSRQPONMLKJIHGFEDCBA".split("").map(context)];

    expect(selectMatchMarkets(contexts).map(({ market }) => market)).toEqual([
      "BTC", "ETH", ..."ABCDEFGHIJKLMNOPQR".split(""),
    ]);
  });

  it("labels non-2xx responses with the operation and status", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("busy", { status: 503 }));
    const client = new HyperliquidClient(fetcher);

    await expect(client.getEligibleMarkets()).rejects.toThrow("metaAndAssetCtxs failed with HTTP 503");
    expect(fetcher).toHaveBeenCalledWith("https://api.hyperliquid.xyz/info", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
      signal: expect.any(AbortSignal),
    }));
  });

  it("requests candles with exact millisecond boundaries", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(candlesFixture));
    const client = new HyperliquidClient(fetcher);
    const start = new Date("2026-06-19T03:30:00.000Z");
    const end = new Date("2026-06-19T04:00:00.000Z");

    await client.getCandles("BTC", "30m", start, end);

    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({
      type: "candleSnapshot",
      req: { coin: "BTC", interval: "30m", startTime: start.getTime(), endTime: end.getTime() },
    });
  });
});
