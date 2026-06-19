import Decimal from "decimal.js";
import { z } from "zod";

const INFO_URL = "https://api.hyperliquid.xyz/info";
const REQUEST_TIMEOUT_MS = 10_000;

const financialString = z.string().refine((value) => {
  try {
    return new Decimal(value).isFinite();
  } catch {
    return false;
  }
}, "Expected a finite decimal string");

const universeAssetSchema = z.object({
  name: z.string().min(1),
  szDecimals: z.number().int().nonnegative(),
  maxLeverage: z.number().positive(),
  isDelisted: z.boolean().optional(),
}).passthrough();

const assetContextSchema = z.object({
  markPx: financialString.nullish(),
  dayNtlVlm: financialString.nullish(),
  openInterest: financialString.nullish(),
  funding: financialString.nullish(),
}).passthrough();

const metaAndAssetContextsSchema = z.tuple([
  z.object({ universe: z.array(universeAssetSchema) }).passthrough(),
  z.array(assetContextSchema),
]);

const candleSchema = z.object({
  t: z.number().int().nonnegative(),
  T: z.number().int().nonnegative(),
  s: z.string().min(1),
  i: z.enum(["30m", "4h", "1d"]),
  o: financialString,
  c: financialString,
  h: financialString,
  l: financialString,
  v: financialString,
  n: z.number().int().nonnegative(),
}).passthrough();

const candlesSchema = z.array(candleSchema);

export type CandleInterval = "30m" | "4h" | "1d";

export interface MarketContext {
  market: string;
  mark: string;
  dayVolume: string | null;
  openInterest: string | null;
  fundingRate: string | null;
  sizeDecimals: number;
  delisted: boolean;
}

export interface MatchMarket {
  market: string;
  sizeDecimals: number;
}

export interface Candle {
  startTime: number;
  endTime: number;
  market: string;
  interval: CandleInterval;
  open: string;
  close: string;
  high: string;
  low: string;
  volume: string;
  trades: number;
}

export interface HyperliquidPort {
  getMarketContexts(): Promise<MarketContext[]>;
  getEligibleMarkets(): Promise<MarketContext[]>;
  getCandles(market: string, interval: CandleInterval, start: Date, end: Date): Promise<Candle[]>;
}

export class HyperliquidError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HyperliquidError";
  }
}

export function normalizeMetaAndAssetContexts(payload: unknown): MarketContext[] {
  return normalizeRuntimeMarketContexts(payload).filter((context) =>
    !context.delisted
    && context.dayVolume !== null
    && context.openInterest !== null
    && new Decimal(context.dayVolume).gt(0)
    && new Decimal(context.openInterest).gt(0));
}

export function normalizeRuntimeMarketContexts(payload: unknown): MarketContext[] {
  const [meta, contexts] = metaAndAssetContextsSchema.parse(payload);
  if (contexts.length !== meta.universe.length) {
    throw new HyperliquidError(
      `metaAndAssetCtxs asset/context length mismatch (${meta.universe.length}/${contexts.length})`,
    );
  }

  return meta.universe.flatMap((asset, index) => {
    const context = contexts[index];
    if (context.markPx == null) return [];
    if (!new Decimal(context.markPx).gt(0)) {
      throw new HyperliquidError(`Market ${asset.name} has an invalid mark price`);
    }

    return [{
      market: asset.name,
      mark: context.markPx,
      dayVolume: context.dayNtlVlm ?? null,
      openInterest: context.openInterest ?? null,
      fundingRate: context.funding ?? null,
      sizeDecimals: asset.szDecimals,
      delisted: asset.isDelisted === true,
    }];
  });
}

export function normalizeCandles(payload: unknown): Candle[] {
  return candlesSchema.parse(payload).map((candle) => ({
    startTime: candle.t,
    endTime: candle.T,
    market: candle.s,
    interval: candle.i,
    open: candle.o,
    close: candle.c,
    high: candle.h,
    low: candle.l,
    volume: candle.v,
    trades: candle.n,
  }));
}

export function selectMatchMarkets(contexts: readonly MarketContext[]): MatchMarket[] {
  const eligible = contexts.filter((context) => !context.delisted && context.dayVolume !== null
    && context.openInterest !== null && new Decimal(context.dayVolume).gt(0) && new Decimal(context.openInterest).gt(0));
  const unique = new Map(eligible.map((context) => [context.market, context]));
  const btc = unique.get("BTC");
  const eth = unique.get("ETH");
  if (!btc || !eth) throw new HyperliquidError("Eligible market roster must include BTC and ETH");

  const sorted = [...unique.values()]
    .filter(({ market }) => market !== "BTC" && market !== "ETH")
    .sort((left, right) => {
      const byVolume = new Decimal(right.dayVolume!).comparedTo(left.dayVolume!);
      return byVolume || left.market.localeCompare(right.market, "en");
    });

  const selected = [btc, eth, ...sorted.slice(0, 18)];
  if (selected.length !== 20) {
    throw new HyperliquidError(`Expected 20 eligible markets, received ${selected.length}`);
  }
  return selected.map(({ market, sizeDecimals }) => ({ market, sizeDecimals }));
}

export class HyperliquidClient implements HyperliquidPort {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  async getEligibleMarkets(): Promise<MarketContext[]> {
    return (await this.getMarketContexts()).filter((context) =>
      !context.delisted
      && context.dayVolume !== null
      && context.openInterest !== null
      && new Decimal(context.dayVolume).gt(0)
      && new Decimal(context.openInterest).gt(0));
  }

  async getMarketContexts(): Promise<MarketContext[]> {
    return normalizeRuntimeMarketContexts(await this.post("metaAndAssetCtxs", { type: "metaAndAssetCtxs" }));
  }

  async getCandles(
    market: string,
    interval: CandleInterval,
    start: Date,
    end: Date,
  ): Promise<Candle[]> {
    assertValidDate(start, "start");
    assertValidDate(end, "end");
    if (start.getTime() >= end.getTime()) {
      throw new HyperliquidError("candleSnapshot start must be before end");
    }
    const candles = normalizeCandles(await this.post("candleSnapshot", {
      type: "candleSnapshot",
      req: { coin: market, interval, startTime: start.getTime(), endTime: end.getTime() },
    }));
    validateCandleResponse(candles, market, interval, start.getTime(), end.getTime());
    return candles;
  }

  private async post(operation: string, body: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetcher(INFO_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      throw new HyperliquidError(`${operation} request failed`, { cause });
    }

    if (!response.ok) {
      throw new HyperliquidError(`${operation} failed with HTTP ${response.status}`);
    }
    try {
      return await response.json();
    } catch (cause) {
      throw new HyperliquidError(`${operation} returned invalid JSON`, { cause });
    }
  }
}

function validateCandleResponse(
  candles: readonly Candle[],
  market: string,
  interval: CandleInterval,
  startTime: number,
  endTime: number,
): void {
  const boundaries = new Set<number>();
  let previousStart: number | undefined;

  for (const candle of candles) {
    if (candle.market !== market) {
      throw new HyperliquidError(`candleSnapshot returned market ${candle.market}, expected ${market}`);
    }
    if (candle.interval !== interval) {
      throw new HyperliquidError(`candleSnapshot returned interval ${candle.interval}, expected ${interval}`);
    }
    if (candle.startTime > candle.endTime) {
      throw new HyperliquidError("candleSnapshot returned a candle with start after end");
    }
    if (candle.startTime < startTime || candle.endTime > endTime) {
      throw new HyperliquidError("candleSnapshot returned a candle outside the requested time window");
    }
    if (boundaries.has(candle.startTime)) {
      throw new HyperliquidError(`candleSnapshot returned duplicate boundary ${candle.startTime}`);
    }
    if (previousStart !== undefined && candle.startTime <= previousStart) {
      throw new HyperliquidError("candleSnapshot returned candles out of chronological order");
    }
    boundaries.add(candle.startTime);
    previousStart = candle.startTime;
  }
}

function assertValidDate(value: Date, label: string): void {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new HyperliquidError(`${label} must be a valid ISO timestamp`);
  }
}
