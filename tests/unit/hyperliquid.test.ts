import candlesFixture from "@/../tests/fixtures/hyperliquid/candles.json";
import contextsFixture from "@/../tests/fixtures/hyperliquid/meta-and-contexts.json";
import {
  HyperliquidClient,
  normalizeCandles,
  normalizeMetaAndAssetContexts,
  normalizeRuntimeMarketContexts,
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

  it("retains runtime markets with a positive mark after delisting or activity loss", () => {
    const payload = structuredClone(contextsFixture) as unknown as [
      { universe: Array<Record<string, unknown>> }, Array<Record<string, unknown>>,
    ];
    payload[0].universe[0].isDelisted = true;
    payload[1][0].dayNtlVlm = null;
    payload[1][0].openInterest = "0";
    expect(normalizeRuntimeMarketContexts(payload)[0]).toMatchObject({
      market: "BTC", mark: "104250.25", dayVolume: null, openInterest: "0", delisted: true,
    });
  });

  it.each(["0", "-1", "NaN", "Infinity", "not-a-decimal"])("rejects invalid mark %s", (mark) => {
    const payload = structuredClone(contextsFixture) as unknown as [unknown, Array<Record<string, unknown>>];
    payload[1][0].markPx = mark;
    expect(() => normalizeRuntimeMarketContexts(payload)).toThrow(/mark/i);
  });

  it("normalizes validated candle financial fields as strings", () => {
    expect(normalizeCandles(candlesFixture)[0]).toEqual({
      startTime: 1781755200000,
      endTime: 1781756999999,
      market: "BTC",
      interval: "30m",
      open: "60",
      close: "61",
      high: "62",
      low: "59",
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
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json([candlesFixture.at(-1)]));
    const client = new HyperliquidClient(fetcher);
    const start = new Date("2026-06-19T03:30:00.000Z");
    const end = new Date("2026-06-19T04:00:00.000Z");

    await client.getCandles("BTC", "30m", start, end);

    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({
      type: "candleSnapshot",
      req: { coin: "BTC", interval: "30m", startTime: start.getTime(), endTime: end.getTime() },
    });
  });

  it.each([
    ["wrong market", (candles: typeof candlesFixture) => { candles[0].s = "ETH"; }],
    ["wrong interval", (candles: typeof candlesFixture) => { candles[0].i = "4h"; }],
    ["reversed response order", (candles: typeof candlesFixture) => { candles.reverse(); }],
    ["end before start", (candles: typeof candlesFixture) => { candles[0].T = candles[0].t - 1; }],
    ["duplicate boundary", (candles: typeof candlesFixture) => { candles.splice(1, 0, { ...candles[0] }); }],
    ["out-of-window candle", (candles: typeof candlesFixture) => { candles[0].t -= 1; }],
  ])("rejects candle responses with %s", async (_case, mutate) => {
    const payload = structuredClone(candlesFixture);
    mutate(payload);
    const client = new HyperliquidClient(vi.fn<typeof fetch>().mockResolvedValue(Response.json(payload)));

    await expect(client.getCandles(
      "BTC",
      "30m",
      new Date("2026-06-18T04:00:00.000Z"),
      new Date("2026-06-19T04:00:00.000Z"),
    )).rejects.toThrow(/candleSnapshot/);
  });
});
