/**
 * Deterministic in-repo demo match.
 *
 * Produces a believable, dramatic 7-day / 336-tick `ReplayDto` with no database,
 * no env, and no network — so `pnpm dev` renders the full arena instantly and it
 * deploys as a static portfolio piece. Everything is seeded, so SSR and client
 * hydration produce identical output (no Date.now / Math.random).
 *
 * Narrative arc: Boomer (disciplined) takes an early lead; Degen (reckless) yolos
 * a 5x SOL long and gets LIQUIDATED at the midpoint, then claws back and steals
 * the lead in the final stretch to win narrowly.
 */
import type {
  Corner,
  ReplayDto,
  ReplayEvent,
  ReplayFrame,
  ReplayMarketRow,
  ReplayPosition,
  Side,
} from "./types";

const TOTAL_TICKS = 336;
const TICK_MS = 30 * 60 * 1000;
const START_ISO = "2026-06-09T00:00:00.000Z";
const STARTING_CAPITAL = 1000;

const DEGEN = "degen";
const BOOMER = "boomer";

// ---- seeded PRNG (mulberry32) ---------------------------------------------
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Piecewise-linear interpolation across [seq, value] keyframes, + bounded noise. */
function buildPath(
  keyframes: Array<[number, number]>,
  rng: () => number,
  noise: number,
): number[] {
  const out: number[] = [];
  for (let s = 0; s <= TOTAL_TICKS; s++) {
    let lo = keyframes[0];
    let hi = keyframes[keyframes.length - 1];
    for (let k = 0; k < keyframes.length - 1; k++) {
      if (s >= keyframes[k][0] && s <= keyframes[k + 1][0]) {
        lo = keyframes[k];
        hi = keyframes[k + 1];
        break;
      }
    }
    const span = hi[0] - lo[0] || 1;
    const base = lerp(lo[1], hi[1], (s - lo[0]) / span);
    const jitter = s === 0 || s === TOTAL_TICKS ? 0 : (rng() - 0.5) * 2 * noise;
    out.push(base + jitter);
  }
  return out;
}

function isoAt(sequence: number): string {
  return new Date(Date.parse(START_ISO) + sequence * TICK_MS).toISOString();
}

function n(value: number, dp = 4): string {
  return value.toFixed(dp).replace(/\.?0+$/, "") || "0";
}

// ---- frozen market roster --------------------------------------------------
const MARKET_BASES: Array<[string, number]> = [
  ["BTC", 64210], ["ETH", 3402], ["SOL", 142.4], ["BNB", 588], ["XRP", 0.62],
  ["AVAX", 37.8], ["LINK", 18.1], ["TON", 7.4], ["NEAR", 6.05], ["TIA", 9.2],
  ["INJ", 27.3], ["AAVE", 94.6], ["ARB", 1.12], ["OP", 2.28], ["SUI", 1.41],
  ["LDO", 2.06], ["DOGE", 0.162], ["SEI", 0.55], ["WIF", 2.71], ["JUP", 1.18],
];

function buildPricePaths(rng: () => number): Record<string, number[]> {
  const paths: Record<string, number[]> = {};
  for (const [market, base] of MARKET_BASES) {
    const path: number[] = [base];
    // Per-market volatility scales with how "alt" it is.
    const vol = market === "BTC" ? 0.004 : market === "ETH" ? 0.006 : 0.011;
    let price = base;
    for (let s = 1; s <= TOTAL_TICKS; s++) {
      const drift = (rng() - 0.5) * 2 * vol;
      price = Math.max(price * (1 + drift), base * 0.4);
      path.push(price);
    }
    paths[market] = path;
  }
  return paths;
}

// ---- scripted position lifecycles ------------------------------------------
interface ScriptedPosition {
  fighterId: string;
  market: string;
  side: Side;
  leverage: number;
  marginUsd: number;
  openSeq: number;
  /** Exclusive: position is gone from this sequence onward. */
  closeSeq: number;
  liquidated?: boolean;
  openReasoning: string;
  openTrash?: string;
  closeReasoning?: string;
  closeTrash?: string;
}

const SCRIPT: ScriptedPosition[] = [
  {
    fighterId: DEGEN, market: "ETH", side: "long", leverage: 3, marginUsd: 220,
    openSeq: 2, closeSeq: 48,
    openReasoning: "ETH 4h structure is breaking out and funding is still cheap. Sizing up.",
    openTrash: "Boomer's still reading the whitepaper.",
    closeReasoning: "Momentum cooling into resistance — booking the move.",
    closeTrash: "Thank you, market.",
  },
  {
    fighterId: BOOMER, market: "BTC", side: "short", leverage: 2, marginUsd: 180,
    openSeq: 4, closeSeq: 96,
    openReasoning: "BTC overextended into prior range high; fading with defined risk.",
    openTrash: "Patience is a position.",
    closeReasoning: "Mean reversion played out. Target hit, closing.",
  },
  {
    fighterId: BOOMER, market: "ETH", side: "short", leverage: 2, marginUsd: 150,
    openSeq: 30, closeSeq: 240,
    openReasoning: "Longs are paying rich funding. Collecting the carry on a hedge.",
  },
  {
    fighterId: DEGEN, market: "SOL", side: "long", leverage: 5, marginUsd: 200,
    openSeq: 60, closeSeq: 150, liquidated: true,
    openReasoning: "SOL breakout confirmed. Max conviction, max leverage.",
    openTrash: "5x or nothing. Watch this.",
  },
  {
    fighterId: DEGEN, market: "AVAX", side: "long", leverage: 2, marginUsd: 120,
    openSeq: 152, closeSeq: TOTAL_TICKS,
    openReasoning: "Rebuilding with discipline this time. Lesson noted.",
    openTrash: "Down bad, not down out.",
  },
  {
    fighterId: BOOMER, market: "SOL", side: "long", leverage: 3, marginUsd: 160,
    openSeq: 180, closeSeq: 320,
    openReasoning: "Leverage flushed out of SOL. Buying the washout for value.",
    openTrash: "Buying your liquidation, thanks.",
    closeReasoning: "Trim into strength, lock the gain.",
  },
  {
    fighterId: DEGEN, market: "BTC", side: "long", leverage: 3, marginUsd: 200,
    openSeq: 300, closeSeq: TOTAL_TICKS,
    openReasoning: "BTC reclaiming the range — pressing the late comeback.",
    openTrash: "Final round. Here we go.",
  },
];

function positionPnl(
  p: ScriptedPosition,
  prices: number[],
  atSeq: number,
): { entry: number; mark: number; pnl: number } {
  const entry = prices[p.openSeq];
  const mark = prices[Math.min(atSeq, p.closeSeq)];
  const qty = (p.marginUsd * p.leverage) / entry;
  const dir = p.side === "long" ? 1 : -1;
  const pnl = qty * (mark - entry) * dir;
  return { entry, mark, pnl };
}

export function buildDemoReplay(): ReplayDto {
  const rng = mulberry32(0x4f137); // fixed seed -> stable across SSR/CSR
  const pricePaths = buildPricePaths(rng);

  const degenEquity = buildPath(
    [[0, 1000], [60, 1062], [110, 982], [150, 909], [205, 1014], [285, 1132], [TOTAL_TICKS, 1184]],
    rng, 2.4,
  );
  const boomerEquity = buildPath(
    [[0, 1000], [40, 1052], [150, 1091], [240, 1096], [300, 1083], [TOTAL_TICKS, 1062]],
    rng, 2.2,
  );

  // ---- frames ----
  const frames: ReplayFrame[] = [];
  for (let s = 0; s <= TOTAL_TICKS; s++) {
    const positions: ReplayPosition[] = [];
    for (const p of SCRIPT) {
      if (s < p.openSeq || s >= p.closeSeq) continue;
      const prices = pricePaths[p.market];
      const { entry, mark, pnl } = positionPnl(p, prices, s);
      positions.push({
        fighterId: p.fighterId,
        market: p.market,
        side: p.side,
        leverage: p.leverage,
        marginUsd: n(p.marginUsd, 2),
        entry: n(entry, entry < 1 ? 5 : 2),
        mark: n(mark, mark < 1 ? 5 : 2),
        pnl: n(pnl, 2),
      });
    }
    const dE = degenEquity[s];
    const bE = boomerEquity[s];
    const leaderId = Math.abs(dE - bE) < 0.01 ? undefined : dE > bE ? DEGEN : BOOMER;
    frames.push({ sequence: s, at: isoAt(s), equity: { [DEGEN]: n(dE, 2), [BOOMER]: n(bE, 2) }, positions, ...(leaderId ? { leaderId } : {}) });
  }

  // ---- events ----
  const events: ReplayEvent[] = [];
  const push = (e: ReplayEvent) => events.push(e);
  const nameOf = (id: string) => (id === DEGEN ? "Degen" : "Boomer");

  for (const p of SCRIPT) {
    const open = positionPnl(p, pricePaths[p.market], p.openSeq);
    push({
      id: `open:${p.fighterId}:${p.market}:${p.openSeq}`,
      sequence: p.openSeq, at: isoAt(p.openSeq), fighterId: p.fighterId, kind: "open",
      summary: `${nameOf(p.fighterId)} opened ${p.side.toUpperCase()} ${p.market} ${p.leverage}x`,
      market: p.market, side: p.side, leverage: p.leverage, amount: n(open.entry, open.entry < 1 ? 5 : 2),
      reasoning: p.openReasoning, ...(p.openTrash ? { trashtalk: p.openTrash } : {}),
    });
    if (p.liquidated) {
      const liq = positionPnl(p, pricePaths[p.market], p.closeSeq);
      push({
        id: `liq:${p.fighterId}:${p.market}:${p.closeSeq}`,
        sequence: p.closeSeq, at: isoAt(p.closeSeq), fighterId: p.fighterId, kind: "liquidation",
        summary: `${nameOf(p.fighterId)} got LIQUIDATED on ${p.market} ${p.leverage}x`,
        market: p.market, side: p.side, leverage: p.leverage, amount: n(liq.pnl, 2),
        trashtalk: p.fighterId === DEGEN ? "This is why we don't yolo 5x. — Boomer" : undefined,
      });
    } else if (p.closeSeq < TOTAL_TICKS) {
      const close = positionPnl(p, pricePaths[p.market], p.closeSeq);
      push({
        id: `close:${p.fighterId}:${p.market}:${p.closeSeq}`,
        sequence: p.closeSeq, at: isoAt(p.closeSeq), fighterId: p.fighterId, kind: "close",
        summary: `${nameOf(p.fighterId)} closed ${p.market} (${close.pnl >= 0 ? "+" : ""}${n(close.pnl, 2)})`,
        market: p.market, amount: n(close.pnl, 2),
        ...(p.closeReasoning ? { reasoning: p.closeReasoning } : {}),
        ...(p.closeTrash ? { trashtalk: p.closeTrash } : {}),
      });
    }
  }

  // a rejection beat — Degen tries to oversize and the engine refuses
  push({
    id: "reject:degen:210", sequence: 210, at: isoAt(210), fighterId: DEGEN, kind: "rejected",
    summary: "Degen's BTC open was REJECTED — margin over 35% of equity",
    reasoning: "Tried to press too hard. Engine said no.", trashtalk: "Rules are rules. — Boomer",
  });

  // a few funding beats
  for (const [seq, who, amt] of [[72, BOOMER, "0.42"], [120, DEGEN, "-0.31"], [216, BOOMER, "0.55"]] as const) {
    push({
      id: `funding:${who}:${seq}`, sequence: seq, at: isoAt(seq), fighterId: who, kind: "funding",
      summary: `${nameOf(who)} ${Number(amt) >= 0 ? "paid" : "received"} funding ${amt}`, amount: amt,
    });
  }

  // lead changes derived from equity crossings
  let prevLeader: string | undefined;
  for (let s = 0; s <= TOTAL_TICKS; s++) {
    const leader = frames[s].leaderId;
    if (leader && leader !== prevLeader && prevLeader !== undefined) {
      push({
        id: `lead:${s}:${leader}`, sequence: s, at: isoAt(s), fighterId: leader, kind: "lead_change",
        summary: `${nameOf(leader)} took the lead`,
      });
    }
    if (leader) prevLeader = leader;
  }

  events.sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id));

  // ---- fighter summaries (final frame) ----
  const finalDegen = degenEquity[TOTAL_TICKS];
  const finalBoomer = boomerEquity[TOTAL_TICKS];
  const winnerId = Math.abs(finalDegen - finalBoomer) < 0.01 ? undefined : finalDegen > finalBoomer ? DEGEN : BOOMER;

  const drawdownOf = (path: number[]) => {
    let peak = path[0];
    let maxDd = 0;
    for (const v of path) {
      if (v > peak) peak = v;
      maxDd = Math.max(maxDd, peak - v);
    }
    return maxDd;
  };
  const countEvents = (id: string, kind: ReplayEvent["kind"]) =>
    events.filter((e) => e.fighterId === id && e.kind === kind).length;

  const fighter = (
    id: string, name: string, model: string, corner: Corner, persona: string,
    finalEquity: number, fees: number, funding: number, path: number[],
  ) => ({
    id, name, model, corner, persona,
    stats: {
      equity: n(finalEquity, 2),
      pnl: n(finalEquity - STARTING_CAPITAL, 2),
      fees: n(fees, 2),
      funding: n(funding, 2),
      maxDrawdown: n(drawdownOf(path), 2),
      failures: 0,
      rejections: countEvents(id, "rejected"),
      liquidations: countEvents(id, "liquidation"),
    },
  });

  const markets: ReplayMarketRow[] = MARKET_BASES.map(([market]) => {
    const path = pricePaths[market];
    const last = path[TOTAL_TICKS];
    const dayAgo = path[Math.max(0, TOTAL_TICKS - 48)];
    return {
      market,
      mark: n(last, last < 1 ? 5 : 2),
      change24h: n(((last - dayAgo) / dayAgo) * 100, 2),
      funding: n((rng() - 0.45) * 0.04, 4),
    };
  });

  return {
    match: {
      id: "demo-match-0001",
      status: "completed",
      startsAt: START_ISO,
      endsAt: isoAt(TOTAL_TICKS),
      totalTicks: TOTAL_TICKS,
      completedTicks: TOTAL_TICKS,
    },
    fighters: [
      fighter(DEGEN, "Degen", "anthropic/claude", "a", "momentum · max conviction", finalDegen, 7.4, -0.31, degenEquity),
      fighter(BOOMER, "Boomer", "openai/gpt", "b", "mean reversion · capital preservation", finalBoomer, 5.1, 0.97, boomerEquity),
    ],
    frames,
    events,
    markets,
    startingCapital: n(STARTING_CAPITAL, 2),
    ...(winnerId ? { winnerId } : {}),
  };
}

let cached: ReplayDto | null = null;
/** Memoized singleton so a request renders one stable match. */
export function getDemoReplay(): ReplayDto {
  if (!cached) cached = buildDemoReplay();
  return cached;
}
