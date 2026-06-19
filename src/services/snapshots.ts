import Decimal from "decimal.js";
import type { HyperliquidPort, MatchMarket, MarketContext } from "./hyperliquid";

const RETURN_WINDOWS = [
  { label: "30m", milliseconds: 30 * 60 * 1_000, field: "return30m" },
  { label: "4h", milliseconds: 4 * 60 * 60 * 1_000, field: "return4h" },
  { label: "24h", milliseconds: 24 * 60 * 60 * 1_000, field: "return24h" },
] as const satisfies readonly { label: string; milliseconds: number; field: keyof MarketReturns }[];

const LONGEST_RETURN_WINDOW_MS = 24 * 60 * 60 * 1_000;

interface MarketReturns {
  return30m: string;
  return4h: string;
  return24h: string;
}

export interface SnapshotMarket extends MarketReturns {
  mark: string;
  fundingRate: string | null;
  dayVolume: string | null;
  openInterest: string | null;
  sizeDecimals: number;
}

export interface MarketSnapshot {
  capturedAt: string;
  markets: Readonly<Record<string, Readonly<SnapshotMarket>>>;
}

export interface FrozenMarketProvider {
  getMatchMarkets(matchId: string): Promise<readonly (Pick<MatchMarket, "market" | "sizeDecimals"> | Pick<MatchMarket, "market">)[]>;
}

export class MarketSnapshotError extends Error {
  readonly retryable: boolean;

  constructor(message: string, options?: ErrorOptions & { retryable?: boolean }) {
    super(message, options);
    this.name = "MarketSnapshotError";
    this.retryable = options?.retryable ?? true;
  }
}

export class SnapshotService {
  constructor(
    private readonly hyperliquid: Pick<HyperliquidPort, "getMarketContexts" | "getCandles">,
    private readonly frozenMarkets: FrozenMarketProvider,
  ) {}

  async build(matchId: string, at: Date): Promise<MarketSnapshot> {
    const capturedAt = isoTimestamp(at);
    const [contexts, roster] = await Promise.all([
      this.hyperliquid.getMarketContexts(),
      this.frozenMarkets.getMatchMarkets(matchId),
    ]);
    const contextsByMarket = new Map(contexts.map((context) => [context.market, context]));

    const missing = roster.find(({ market }) => !contextsByMarket.get(market)?.mark);
    if (missing) {
      throw new MarketSnapshotError(`Frozen market ${missing.market} has no current mark price`);
    }

    const entries = await Promise.all(roster.map(async (frozen) => {
      const { market } = frozen;
      const context = contextsByMarket.get(market)!;
      const sizeDecimals = "sizeDecimals" in frozen ? frozen.sizeDecimals : context.sizeDecimals;
      return [market, await this.snapshotMarket(context, sizeDecimals, at)] as const;
    }));
    const markets = Object.fromEntries(entries);
    for (const market of Object.values(markets)) Object.freeze(market);
    return Object.freeze({ capturedAt, markets: Object.freeze(markets) });
  }

  private async snapshotMarket(context: MarketContext, sizeDecimals: number, at: Date): Promise<SnapshotMarket> {
    const start = new Date(at.getTime() - LONGEST_RETURN_WINDOW_MS);
    const candles = await this.hyperliquid.getCandles(context.market, "30m", start, at);
    const candlesByStart = new Map(candles.map((candle) => [candle.startTime, candle]));

    const values = RETURN_WINDOWS.map(({ label, milliseconds, field }) => {
      const targetTime = at.getTime() - milliseconds;
      const openingPrice = candlesByStart.get(targetTime)?.open;
      if (openingPrice == null) {
        throw new MarketSnapshotError(`${context.market} ${label} exact-boundary candle is missing`);
      }
      const open = new Decimal(openingPrice);
      if (!open.gt(0)) {
        throw new MarketSnapshotError(`${context.market} ${label} return candle has an invalid open price`);
      }
      return [field, canonicalReturn(new Decimal(context.mark).div(open).minus(1))] as const;
    });

    const returns = Object.fromEntries(values) as unknown as MarketReturns;
    return {
      mark: context.mark,
      fundingRate: context.fundingRate,
      dayVolume: context.dayVolume,
      openInterest: context.openInterest,
      sizeDecimals,
      ...returns,
    };
  }
}

function isoTimestamp(value: Date): string {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new MarketSnapshotError("snapshot time must be a valid ISO timestamp", { retryable: false });
  }
  if (
    ![0, 30].includes(value.getUTCMinutes())
    || value.getUTCSeconds() !== 0
    || value.getUTCMilliseconds() !== 0
  ) {
    throw new MarketSnapshotError("snapshot time must be on a UTC half-hour boundary", { retryable: false });
  }
  return value.toISOString();
}

function canonicalReturn(value: Decimal): string {
  const normalized = value.toFixed(12).replace(/(?:\.0+|(?:(\.\d*?)0+))$/, "$1");
  return normalized === "-0" ? "0" : normalized;
}
