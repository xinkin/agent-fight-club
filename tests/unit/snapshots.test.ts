import {
  SnapshotService,
  MarketSnapshotError,
  type FrozenMarketProvider,
} from "@/services/snapshots";
import candlesFixture from "@/../tests/fixtures/hyperliquid/candles.json";
import { normalizeCandles, type MarketContext } from "@/services/hyperliquid";
import { describe, expect, it, vi } from "vitest";

const at = new Date("2026-06-19T04:00:00.000Z");
const btc: MarketContext = {
  market: "BTC", mark: "120", dayVolume: "2000", openInterest: "300", fundingRate: "0.001",
  sizeDecimals: 5, delisted: false,
};

describe("SnapshotService", () => {
  it("builds one frozen snapshot with exact return intervals", async () => {
    const client = {
      getMarketContexts: vi.fn().mockResolvedValue([btc]),
      getCandles: vi.fn().mockResolvedValue(normalizeCandles(candlesFixture)),
    };
    const roster: FrozenMarketProvider = { getMatchMarkets: vi.fn().mockResolvedValue([{ market: "BTC", sizeDecimals: 5 }]) };
    const service = new SnapshotService(client, roster);

    const snapshot = await service.build("match-1", at);

    expect(snapshot).toEqual({
      capturedAt: "2026-06-19T04:00:00.000Z",
      markets: {
        BTC: {
          mark: "120", fundingRate: "0.001", dayVolume: "2000", openInterest: "300", sizeDecimals: 5,
          return30m: "0.2", return4h: "0.5", return24h: "1",
        },
      },
    });
    expect(client.getMarketContexts).toHaveBeenCalledTimes(1);
    expect(roster.getMatchMarkets).toHaveBeenCalledWith("match-1");
    expect(client.getCandles).toHaveBeenCalledTimes(1);
    expect(client.getCandles).toHaveBeenCalledWith(
      "BTC", "30m", new Date("2026-06-18T04:00:00.000Z"), at,
    );
  });

  it("fails before candle loading when a frozen market has no current mark", async () => {
    const client = {
      getMarketContexts: vi.fn().mockResolvedValue([]),
      getCandles: vi.fn(),
    };
    const service = new SnapshotService(client, { getMatchMarkets: async () => [{ market: "BTC" }] });

    await expect(service.build("match-1", at)).rejects.toBeInstanceOf(MarketSnapshotError);
    expect(client.getCandles).not.toHaveBeenCalled();
  });

  it("uses runtime contexts so a delisted frozen market remains snapshot-able", async () => {
    const runtime = { ...btc, delisted: true as const, dayVolume: null, openInterest: "0" };
    const client = {
      getEligibleMarkets: vi.fn().mockResolvedValue([]),
      getMarketContexts: vi.fn().mockResolvedValue([runtime]),
      getCandles: vi.fn().mockResolvedValue(normalizeCandles(candlesFixture)),
    };
    const service = new SnapshotService(client, { getMatchMarkets: async () => [{ market: "BTC", sizeDecimals: 3 }] });
    const result = await service.build("match-1", at);
    expect(result.markets.BTC).toMatchObject({ sizeDecimals: 3, dayVolume: null, openInterest: "0" });
    expect(client.getEligibleMarkets).not.toHaveBeenCalled();
  });

  it("rejects invalid snapshot timestamps", async () => {
    const service = new SnapshotService(
      { getMarketContexts: vi.fn(), getCandles: vi.fn() },
      { getMatchMarkets: vi.fn() },
    );

    await expect(service.build("match-1", new Date("invalid"))).rejects.toThrow(/valid ISO timestamp/);
  });

  it("rejects snapshot times outside UTC half-hour boundaries", async () => {
    const service = new SnapshotService(
      { getMarketContexts: vi.fn(), getCandles: vi.fn() },
      { getMatchMarkets: vi.fn() },
    );

    await expect(service.build("match-1", new Date("2026-06-19T04:15:00.000Z")))
      .rejects.toThrow(/UTC half-hour boundary/);
  });

  it("fails explicitly when an exact return candle is missing", async () => {
    const withoutFourHourBoundary = normalizeCandles(candlesFixture)
      .filter(({ startTime }) => startTime !== new Date("2026-06-19T00:00:00.000Z").getTime());
    const client = {
      getMarketContexts: vi.fn().mockResolvedValue([btc]),
      getCandles: vi.fn().mockResolvedValue(withoutFourHourBoundary),
    };
    const service = new SnapshotService(client, { getMatchMarkets: async () => [{ market: "BTC" }] });

    await expect(service.build("match-1", at)).rejects.toThrow("BTC 4h exact-boundary candle is missing");
  });
});
