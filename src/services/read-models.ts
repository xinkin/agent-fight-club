import { asc, desc, eq, inArray } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { valuePosition } from "@/domain/accounting";
import { canonical, D } from "@/domain/decimal";
import type { MarketSnapshot } from "@/services/snapshots";
import * as schema from "@/db/schema";

const TOTAL_TICKS = 336 as const;

type ReadDb = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface ArenaDto {
  match: {
    id: string;
    status: string;
    startsAt: string;
    endsAt: string;
    completedTicks: number;
    totalTicks: typeof TOTAL_TICKS;
  };
  fighters: Array<{
    id: string;
    name: string;
    model: string;
    equity: string;
    pnl: string;
    fees: string;
    funding: string;
    maxDrawdown: string;
    failures: number;
    rejections: number;
    liquidations: number;
    liquidationTotal: string;
  }>;
  positions: Array<{
    fighterId: string;
    market: string;
    side: "long" | "short";
    leverage: number;
    entry: string;
    mark: string;
    pnl: string;
  }>;
  reveals: Array<{
    id: string;
    sequence: number;
    occurredAt: string;
    fighterId?: string;
    kind: string;
    summary: string;
    reasoning?: string;
    trashtalk?: string;
  }>;
  markets: Array<{ market: string; mark: string; change24h: string; funding: string }>;
  leaderId?: string;
  winnerId?: string;
}

export class ArenaReadService {
  constructor(private readonly db: ReadDb) {}

  async getCurrentArena(): Promise<ArenaDto | null> {
    const [active] = await this.db.select({ id: schema.matches.id }).from(schema.matches)
      .where(eq(schema.matches.state, "active")).orderBy(desc(schema.matches.startsAt)).limit(1);
    if (active) return this.getArena(active.id);
    const [completed] = await this.db.select({ id: schema.matches.id }).from(schema.matches)
      .where(eq(schema.matches.state, "completed")).orderBy(desc(schema.matches.endsAt), desc(schema.matches.createdAt)).limit(1);
    return completed ? this.getArena(completed.id) : null;
  }

  async getArena(matchId: string): Promise<ArenaDto | null> {
    const [match] = await this.db.select().from(schema.matches).where(eq(schema.matches.id, matchId)).limit(1);
    if (!match) return null;

    const fighters = await this.db.select().from(schema.matchFighters)
      .where(eq(schema.matchFighters.matchId, matchId)).orderBy(asc(schema.matchFighters.id));
    const fighterIds = fighters.map(({ id }) => id);
    const [matchTicks, roster, storedPositions, events, storedOrders] = await Promise.all([
      this.db.select().from(schema.ticks).where(eq(schema.ticks.matchId, matchId)).orderBy(desc(schema.ticks.sequence)),
      this.db.select().from(schema.matchMarkets).where(eq(schema.matchMarkets.matchId, matchId)).orderBy(asc(schema.matchMarkets.market)),
      fighterIds.length === 0 ? Promise.resolve([]) : this.db.select().from(schema.positions).where(inArray(schema.positions.matchFighterId, fighterIds)),
      fighterIds.length === 0 ? Promise.resolve([]) : this.db.select().from(schema.accountEvents).where(inArray(schema.accountEvents.matchFighterId, fighterIds)).orderBy(asc(schema.accountEvents.createdAt), asc(schema.accountEvents.id)),
      fighterIds.length === 0 ? Promise.resolve([]) : this.db.select().from(schema.orders).where(inArray(schema.orders.matchFighterId, fighterIds)),
    ]);
    const tickIds = matchTicks.map(({ id }) => id);
    const storedDecisions = tickIds.length === 0 ? [] : await this.db.select().from(schema.decisions)
      .where(inArray(schema.decisions.tickId, tickIds));
    const tickById = new Map(matchTicks.map((tick) => [tick.id, tick]));
    const latestSnapshot = matchTicks.find((tick) => tick.state === "completed" && tick.snapshot)?.snapshot as MarketSnapshot | undefined;
    const markFor = (market: string, fallback: string) => latestSnapshot?.markets[market]?.mark ?? fallback;

    const publicFighters = fighters.map((fighter) => {
      const ownEvents = events.filter(({ matchFighterId }) => matchFighterId === fighter.id);
      const fees = ownEvents.reduce((total, event) => total
        .add(metadataDecimal(event.metadata, "openingFee"))
        .add(metadataDecimal(event.metadata, "closingFee")), D(0));
      const funding = ownEvents.filter(({ type }) => type === "funding")
        .reduce((total, event) => total.add(event.amount), D(0));
      const liquidations = ownEvents.filter(({ type }) => type === "liquidation");
      const liquidationTotal = liquidations.reduce(
        (total, event) => total.add(metadataDecimal(event.metadata, "liquidationPenalty")), D(0),
      );
      const failures = storedDecisions.filter(
        (decision) => decision.matchFighterId === fighter.id && decision.state !== "valid",
      ).length;
      const rejections = storedOrders.filter(
        (order) => order.matchFighterId === fighter.id && order.status === "rejected",
      ).length;
      return {
        id: fighter.id,
        name: fighter.name,
        model: fighter.model,
        equity: canonical(fighter.equity),
        pnl: canonical(D(fighter.equity).minus(match.startingCapital)),
        fees: canonical(fees),
        funding: canonical(funding),
        maxDrawdown: maxDrawdown(match.startingCapital, [
          ...ownEvents.map(({ balanceAfter }) => balanceAfter),
          fighter.equity,
        ]),
        failures,
        rejections,
        liquidations: liquidations.length,
        liquidationTotal: canonical(liquidationTotal),
      };
    });
    const leader = publicFighters.reduce<(typeof publicFighters)[number] | undefined>(
      (best, fighter) => !best || D(fighter.equity).gt(best.equity) ? fighter : best,
      undefined,
    );

    return {
      match: {
        id: match.id,
        status: match.state,
        startsAt: match.startsAt.toISOString(),
        endsAt: match.endsAt.toISOString(),
        completedTicks: matchTicks.filter(({ state }) => state === "completed").length,
        totalTicks: TOTAL_TICKS,
      },
      fighters: publicFighters,
      positions: storedPositions.filter(({ status }) => status === "open").map((position) => {
        const mark = markFor(position.market, position.entryPrice);
        const valuation = valuePosition({
          quantity: position.quantity,
          entryPrice: position.entryPrice,
          initialMargin: position.initialMargin,
          cumulativeFunding: position.accumulatedFunding,
          side: position.side as "long" | "short",
          mark,
        });
        return {
          fighterId: position.matchFighterId,
          market: position.market,
          side: position.side as "long" | "short",
          leverage: Number(position.leverage),
          entry: canonical(position.entryPrice),
          mark: canonical(mark),
          pnl: canonical(D(valuation.unrealizedPnl).minus(position.accumulatedFunding)),
        };
      }),
      reveals: storedDecisions.map((decision) => {
        const tick = tickById.get(decision.tickId)!;
        return {
          id: decision.id,
          sequence: tick.sequence,
          occurredAt: (tick.completedAt ?? decision.createdAt).toISOString(),
          fighterId: decision.matchFighterId,
          kind: decision.state === "valid" ? "decision" : "failure",
          summary: decision.state === "valid" ? "Decision revealed" : "Decision unavailable",
          ...(decision.publicReasoning ? { reasoning: decision.publicReasoning } : {}),
          ...(decision.trashTalk ? { trashtalk: decision.trashTalk } : {}),
        };
      }).sort((left, right) => right.sequence - left.sequence || right.occurredAt.localeCompare(left.occurredAt)),
      markets: roster.map(({ market }) => {
        const value = latestSnapshot?.markets[market];
        return {
          market,
          mark: canonical(value?.mark ?? "0"),
          change24h: canonical(value?.return24h ?? "0"),
          funding: canonical(value?.fundingRate ?? "0"),
        };
      }),
      ...(leader ? { leaderId: leader.id } : {}),
      ...(match.winnerMatchFighterId ? { winnerId: match.winnerMatchFighterId } : {}),
    };
  }
}

function metadataDecimal(value: unknown, key: string) {
  if (!isRecord(value) || typeof value[key] !== "string") return D(0);
  try {
    return D(value[key]);
  } catch {
    return D(0);
  }
}

function maxDrawdown(startingCapital: string, balances: Array<string | null>): string {
  let peak = D(startingCapital);
  let maximum = D(0);
  for (const balance of balances) {
    if (balance === null) continue;
    const current = D(balance);
    if (current.gt(peak)) peak = current;
    const drawdown = peak.minus(current);
    if (drawdown.gt(maximum)) maximum = drawdown;
  }
  return canonical(maximum);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
