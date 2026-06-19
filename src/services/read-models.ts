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
    const [matchTicks, roster, storedPositions, events, storedOrders, checkpoints] = await Promise.all([
      this.db.select().from(schema.ticks).where(eq(schema.ticks.matchId, matchId)).orderBy(desc(schema.ticks.sequence)),
      this.db.select().from(schema.matchMarkets).where(eq(schema.matchMarkets.matchId, matchId)).orderBy(asc(schema.matchMarkets.market)),
      fighterIds.length === 0 ? Promise.resolve([]) : this.db.select().from(schema.positions).where(inArray(schema.positions.matchFighterId, fighterIds)),
      fighterIds.length === 0 ? Promise.resolve([]) : this.db.select().from(schema.accountEvents).where(inArray(schema.accountEvents.matchFighterId, fighterIds)).orderBy(asc(schema.accountEvents.createdAt), asc(schema.accountEvents.id)),
      fighterIds.length === 0 ? Promise.resolve([]) : this.db.select().from(schema.orders).where(inArray(schema.orders.matchFighterId, fighterIds)),
      fighterIds.length === 0 ? Promise.resolve([]) : this.db.select().from(schema.fighterEquityCheckpoints).where(inArray(schema.fighterEquityCheckpoints.matchFighterId, fighterIds)),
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
        .reduce((total, event) => total.minus(event.amount), D(0));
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
        name: escapePublicText(fighter.name),
        model: escapePublicText(fighter.model),
        equity: canonical(fighter.equity),
        pnl: canonical(D(fighter.equity).minus(match.startingCapital)),
        fees: canonical(fees),
        funding: canonical(funding),
        maxDrawdown: maxDrawdown(match.startingCapital, checkpoints
          .filter(({ matchFighterId }) => matchFighterId === fighter.id)
          .sort((left, right) => tickById.get(left.tickId)!.sequence - tickById.get(right.tickId)!.sequence)
          .map(({ equity }) => equity)),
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
    const uniqueLeader = leader && publicFighters.filter((fighter) => D(fighter.equity).eq(leader.equity)).length === 1
      ? leader : undefined;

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
          market: escapePublicText(position.market),
          side: position.side as "long" | "short",
          leverage: Number(position.leverage),
          entry: canonical(position.entryPrice),
          mark: canonical(mark),
          pnl: canonical(D(valuation.unrealizedPnl).minus(position.accumulatedFunding)),
        };
      }),
      reveals: publicReveals({ storedDecisions, storedOrders, storedPositions, events, checkpoints, tickById, fighters }),
      markets: roster.map(({ market }) => {
        const value = latestSnapshot?.markets[market];
        return {
          market: escapePublicText(market),
          mark: canonical(value?.mark ?? "0"),
          change24h: canonical(value?.return24h ?? "0"),
          funding: canonical(value?.fundingRate ?? "0"),
        };
      }),
      ...(uniqueLeader ? { leaderId: uniqueLeader.id } : {}),
      ...(match.winnerMatchFighterId ? { winnerId: match.winnerMatchFighterId } : {}),
    };
  }
}

interface RevealSources {
  storedDecisions: Array<typeof schema.decisions.$inferSelect>;
  storedOrders: Array<typeof schema.orders.$inferSelect>;
  storedPositions: Array<typeof schema.positions.$inferSelect>;
  events: Array<typeof schema.accountEvents.$inferSelect>;
  checkpoints: Array<typeof schema.fighterEquityCheckpoints.$inferSelect>;
  tickById: Map<string, typeof schema.ticks.$inferSelect>;
  fighters: Array<typeof schema.matchFighters.$inferSelect>;
}

function publicReveals({ storedDecisions, storedOrders, storedPositions, events, checkpoints, tickById, fighters }: RevealSources): ArenaDto["reveals"] {
  type OrderedReveal = ArenaDto["reveals"][number] & { priority: number };
  const decisionsById = new Map(storedDecisions.map((decision) => [decision.id, decision]));
  const positionsById = new Map(storedPositions.map((position) => [position.id, position]));
  const fighterNames = new Map(fighters.map((fighter) => [fighter.id, escapePublicText(fighter.name)]));
  const reveals: OrderedReveal[] = [];

  for (const decision of storedDecisions) {
    const tick = tickById.get(decision.tickId)!;
    if (tick.state !== "completed") continue;
    reveals.push({
      id: decision.id,
      sequence: tick.sequence,
      occurredAt: (tick.completedAt ?? decision.createdAt).toISOString(),
      fighterId: decision.matchFighterId,
      kind: decision.state === "valid" ? "decision" : "failure",
      summary: decision.state === "valid" ? "Decision revealed" : "Decision unavailable",
      ...(decision.publicReasoning ? { reasoning: escapePublicText(decision.publicReasoning) } : {}),
      ...(decision.trashTalk ? { trashtalk: escapePublicText(decision.trashTalk) } : {}),
      priority: 10,
    });
  }

  for (const order of storedOrders) {
    const decision = decisionsById.get(order.decisionId);
    const tick = decision ? tickById.get(decision.tickId) : undefined;
    if (!decision || !tick || tick.state !== "completed") continue;
    const market = escapePublicText(order.market);
    const action = order.action === "open" ? "Opened" : order.action === "close" ? "Closed" : "Filled";
    reveals.push({
      id: order.id,
      sequence: tick.sequence,
      occurredAt: order.createdAt.toISOString(),
      fighterId: order.matchFighterId,
      kind: order.status === "rejected" ? "order_rejected" : "order_filled",
      summary: order.status === "rejected"
        ? `Rejected ${market}: ${escapePublicText(order.rejectionReason ?? "unknown")}`
        : `${action} ${market}${order.side ? ` ${escapePublicText(order.side)}` : ""}`,
      priority: order.status === "rejected" ? 30 : 20,
    });
  }

  for (const event of events) {
    const tick = event.tickId ? tickById.get(event.tickId) : undefined;
    if (!tick || tick.state !== "completed" || !["funding", "liquidation"].includes(event.type)) continue;
    const market = event.positionId ? positionsById.get(event.positionId)?.market : undefined;
    const eventMarket = market ? ` ${escapePublicText(market)}` : "";
    const name = fighterNames.get(event.matchFighterId) ?? "Fighter";
    const economicAmount = canonical(D(event.amount).negated());
    reveals.push({
      id: event.id,
      sequence: tick.sequence,
      occurredAt: event.createdAt.toISOString(),
      fighterId: event.matchFighterId,
      kind: event.type,
      summary: event.type === "funding"
        ? `${name} funding ${economicAmount}`
        : `${name} liquidated${eventMarket}`,
      priority: event.type === "funding" ? 40 : 50,
    });
  }

  let previousLeaderId: string | undefined;
  const checkpointTicks = [...new Set(checkpoints.map(({ tickId }) => tickId))]
    .map((tickId) => tickById.get(tickId))
    .filter((tick): tick is typeof schema.ticks.$inferSelect => tick !== undefined && tick.state === "completed")
    .sort((left, right) => left.sequence - right.sequence);
  for (const tick of checkpointTicks) {
    const pair = checkpoints.filter(({ tickId }) => tickId === tick.id);
    if (pair.length !== fighters.length) continue;
    const ranked = [...pair].sort((left, right) => D(right.equity).comparedTo(left.equity));
    const leaderId = D(ranked[0].equity).eq(ranked[1].equity) ? undefined : ranked[0].matchFighterId;
    if (leaderId) {
      if (previousLeaderId && leaderId !== previousLeaderId) {
        reveals.push({
          id: `lead:${tick.id}:${leaderId}`,
          sequence: tick.sequence,
          occurredAt: (tick.completedAt ?? tick.updatedAt).toISOString(),
          fighterId: leaderId,
          kind: "lead_change",
          summary: `${fighterNames.get(leaderId) ?? "Fighter"} took the lead`,
          priority: 60,
        });
      }
      previousLeaderId = leaderId;
    }
  }

  return reveals.sort((left, right) =>
    right.sequence - left.sequence
    || left.priority - right.priority
    || right.occurredAt.localeCompare(left.occurredAt)
    || left.id.localeCompare(right.id))
    .map((reveal) => {
      const publicReveal: Partial<OrderedReveal> = { ...reveal };
      delete publicReveal.priority;
      return publicReveal as ArenaDto["reveals"][number];
    });
}

function metadataDecimal(value: unknown, key: string) {
  if (!isRecord(value) || typeof value[key] !== "string") return D(0);
  try {
    return D(value[key]);
  } catch {
    return D(0);
  }
}

function maxDrawdown(startingCapital: string, equities: string[]): string {
  let peak = D(startingCapital);
  let maximum = D(0);
  for (const equity of equities) {
    const current = D(equity);
    if (current.gt(peak)) peak = current;
    const drawdown = peak.minus(current);
    if (drawdown.gt(maximum)) maximum = drawdown;
  }
  return canonical(maximum);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function escapePublicText(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  })[character]!);
}
