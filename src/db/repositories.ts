import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, inArray, isNull, lt, lte, ne, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { settleDecision, type SettlementResult } from "@/domain/settlement";
import { valuePosition } from "@/domain/accounting";
import { canonical, D } from "@/domain/decimal";
import type { Decision, Portfolio, Snapshot } from "@/domain/types";
import type { OpponentPreviousPublicState } from "@/services/prompts";
import type { MarketSnapshot } from "@/services/snapshots";
import type { MatchMarket } from "@/services/hyperliquid";
import * as schema from "./schema";

const MATCH_TICKS = 7 * 24 * 2;
const TICK_INTERVAL_MS = 30 * 60 * 1000;
const CLAIM_LEASE_MS = 5 * 60 * 1000;

type RepositoryDb = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface CreateMatchInput {
  startsAt: Date;
  fighterTemplateIds: readonly [string, string] | readonly string[];
  markets: readonly MatchMarket[];
}

export type SaveDecisionInput = typeof schema.decisions.$inferInsert;
export type FencedResult<T> = { status: "applied"; value: T } | { status: "lost_lease" };

export interface DecisionContext {
  publicStates: Record<string, OpponentPreviousPublicState>;
}

export interface SettleTickInput {
  tickId: string;
  claimToken: string;
}

export interface StoredTickError {
  category: string;
  occurredAt: string;
}

export interface RunnableFighter {
  id: string;
  name: string;
  model: string;
  personality: string;
  strategy: string;
  promptVersion: string;
  portfolio: unknown;
  opponentPreviousPublicState: OpponentPreviousPublicState;
  promptPayload: Record<string, unknown>;
}

export class MatchRepository {
  constructor(private readonly db: RepositoryDb) {}

  async createMatch(input: CreateMatchInput) {
    if (input.fighterTemplateIds.length !== 2 || new Set(input.fighterTemplateIds).size !== 2) {
      throw new Error("A match requires exactly two distinct fighter templates");
    }
    const frozenMarkets = input.markets;
    if (frozenMarkets.length !== 20 || new Set(frozenMarkets.map(({ market }) => market)).size !== 20) {
      throw new Error("A match requires exactly 20 distinct markets");
    }

    return this.db.transaction(async (tx) => {
      const templates = await tx
        .select()
        .from(schema.fighterTemplates)
        .where(inArray(schema.fighterTemplates.id, [...input.fighterTemplateIds]));
      if (templates.length !== 2) throw new Error("One or more fighter templates do not exist");

      const startingCapital = "1000";
      const [match] = await tx
        .insert(schema.matches)
        .values({
          startsAt: input.startsAt,
          endsAt: new Date(input.startsAt.getTime() + 7 * 24 * 60 * 60 * 1000),
          startingCapital,
          rulesetVersion: "v1",
        })
        .returning();

      const byId = new Map(templates.map((template) => [template.id, template]));
      await tx.insert(schema.matchFighters).values(
        input.fighterTemplateIds.map((id) => {
          const template = byId.get(id)!;
          const snapshot = {
            slug: template.slug,
            name: template.name,
            model: template.model,
            personality: template.personality,
            strategy: template.strategy,
            promptVersion: template.promptVersion,
          };
          return {
            matchId: match.id,
            fighterTemplateId: template.id,
            ...snapshot,
            templateSnapshot: snapshot,
            freeCash: startingCapital,
            equity: startingCapital,
          };
        }),
      );

      await tx.insert(schema.matchMarkets).values(
        frozenMarkets.map(({ market, sizeDecimals }) => ({ matchId: match.id, market, sizeDecimals })),
      );
      await tx.insert(schema.ticks).values(
        Array.from({ length: MATCH_TICKS }, (_, sequence) => ({
          matchId: match.id,
          sequence,
          scheduledAt: new Date(input.startsAt.getTime() + sequence * TICK_INTERVAL_MS),
        })),
      );

      return match;
    });
  }

  async countTicks(matchId: string) {
    const [row] = await this.db
      .select({ value: count() })
      .from(schema.ticks)
      .where(eq(schema.ticks.matchId, matchId));
    return row.value;
  }

  async claimLatestDueTick(now: Date) {
    const claimToken = randomUUID();
    return this.db.transaction(async (tx) => {
      const activeMatches = await tx.select({ id: schema.matches.id }).from(schema.matches)
        .where(inArray(schema.matches.state, ["scheduled", "active"]))
        .orderBy(asc(schema.matches.id)).for("update");

      for (const match of activeMatches) {
        const [unfinished] = await tx.select().from(schema.ticks).where(and(
          eq(schema.ticks.matchId, match.id),
          inArray(schema.ticks.state, ["claimed", "snapshot_ready", "decisions_ready"]),
        )).orderBy(asc(schema.ticks.sequence)).limit(1).for("update");

        if (unfinished) {
          const staleBefore = new Date(now.getTime() - CLAIM_LEASE_MS);
          if (!unfinished.claimedAt || unfinished.claimedAt > staleBefore) continue;
          const [reclaimed] = await tx.update(schema.ticks)
            .set({ claimToken, claimGeneration: sql`${schema.ticks.claimGeneration} + 1`, claimedAt: now, updatedAt: now })
            .where(and(
              eq(schema.ticks.id, unfinished.id),
              unfinished.claimToken === null
                ? isNull(schema.ticks.claimToken)
                : eq(schema.ticks.claimToken, unfinished.claimToken),
            ))
            .returning();
          if (reclaimed) {
            await tx.update(schema.matches).set({ state: "active", updatedAt: new Date() }).where(and(
              eq(schema.matches.id, match.id), eq(schema.matches.state, "scheduled"),
            ));
          }
          return reclaimed ?? null;
        }

        const [due] = await tx.select().from(schema.ticks).where(and(
          eq(schema.ticks.matchId, match.id), eq(schema.ticks.state, "scheduled"), lte(schema.ticks.scheduledAt, now),
        )).orderBy(desc(schema.ticks.scheduledAt), desc(schema.ticks.sequence)).limit(1).for("update");
        if (!due) continue;

        await tx.update(schema.ticks).set({ state: "skipped", updatedAt: new Date() }).where(and(
          eq(schema.ticks.matchId, match.id), eq(schema.ticks.state, "scheduled"),
          lte(schema.ticks.scheduledAt, now), ne(schema.ticks.id, due.id),
        ));
        const [claimed] = await tx.update(schema.ticks)
          .set({ state: "claimed", claimToken, claimGeneration: sql`${schema.ticks.claimGeneration} + 1`, claimedAt: now, updatedAt: now })
          .where(and(eq(schema.ticks.id, due.id), eq(schema.ticks.state, "scheduled"))).returning();
        if (claimed) {
          await tx.update(schema.matches).set({ state: "active", updatedAt: new Date() }).where(and(
            eq(schema.matches.id, match.id), eq(schema.matches.state, "scheduled"),
          ));
        }
        return claimed ?? null;
      }
      return null;
    });
  }

  async captureDecisionContext(tickId: string, claimToken: string): Promise<FencedResult<DecisionContext>> {
    return this.db.transaction(async (tx) => {
      const [tick] = await tx.select().from(schema.ticks)
        .where(and(eq(schema.ticks.id, tickId), eq(schema.ticks.claimToken, claimToken))).for("update");
      if (!tick || tick.state === "completed" || tick.state === "skipped") return { status: "lost_lease" };
      if (tick.decisionContext) return { status: "applied", value: tick.decisionContext as DecisionContext };
      const fighters = await tx.select().from(schema.matchFighters)
        .where(eq(schema.matchFighters.matchId, tick.matchId)).orderBy(asc(schema.matchFighters.id));
      const [previousTick] = await tx.select().from(schema.ticks).where(and(
        eq(schema.ticks.matchId, tick.matchId), lt(schema.ticks.sequence, tick.sequence), eq(schema.ticks.state, "completed"),
      )).orderBy(desc(schema.ticks.sequence)).limit(1);
      const previousDecisions = previousTick
        ? await tx.select().from(schema.decisions).where(eq(schema.decisions.tickId, previousTick.id)) : [];
      const publicStates: Record<string, OpponentPreviousPublicState> = {};
      for (const fighter of fighters) {
        const portfolio = await this.loadPortfolio(fighter.id, tx);
        const previousDecision = previousDecisions.find(({ matchFighterId }) => matchFighterId === fighter.id);
        const previousSnapshot = previousTick?.snapshot as MarketSnapshot | null;
        const positionStates = portfolio.positions.map((position) => {
          const mark = previousSnapshot?.markets[position.market]?.mark ?? position.entryPrice;
          const valuation = valuePosition({ ...position, mark });
          return {
            market: position.market, side: position.side, leverage: position.leverage, entry: position.entryPrice,
            mark, pnl: canonical(D(valuation.unrealizedPnl).minus(position.cumulativeFunding)),
          };
        });
        const [match] = await tx.select({ startingCapital: schema.matches.startingCapital })
          .from(schema.matches).where(eq(schema.matches.id, fighter.matchId));
        publicStates[fighter.id] = {
          id: fighter.id, slug: fighter.slug, name: fighter.name, model: fighter.model, equity: fighter.equity,
          pnl: canonical(D(fighter.equity).minus(match.startingCapital)), positions: positionStates,
          ...(previousDecision?.parsedPayload
            ? { lastRevealedAction: JSON.stringify((previousDecision.parsedPayload as Decision).orders) } : {}),
        };
      }
      const value: DecisionContext = { publicStates };
      const [stored] = await tx.update(schema.ticks).set({ decisionContext: value, updatedAt: new Date() })
        .where(and(eq(schema.ticks.id, tickId), eq(schema.ticks.claimToken, claimToken), isNull(schema.ticks.decisionContext))).returning();
      if (!stored) return { status: "lost_lease" };
      return { status: "applied", value };
    });
  }

  async saveSnapshot(tickId: string, claimToken: string, snapshot: unknown): Promise<FencedResult<unknown>> {
    return this.db.transaction(async (tx) => {
      const [tick] = await tx.select().from(schema.ticks)
        .where(and(eq(schema.ticks.id, tickId), eq(schema.ticks.claimToken, claimToken))).for("update");
      if (!tick || tick.state === "completed" || tick.state === "skipped") return { status: "lost_lease" };
      if (tick.snapshot !== null) return { status: "applied", value: tick.snapshot };
      const [stored] = await tx.update(schema.ticks)
        .set({ snapshot, state: "snapshot_ready", updatedAt: new Date() })
        .where(and(eq(schema.ticks.id, tickId), eq(schema.ticks.claimToken, claimToken), isNull(schema.ticks.snapshot))).returning();
      return stored ? { status: "applied", value: stored.snapshot } : { status: "lost_lease" };
    });
  }

  async saveDecision(claimToken: string, input: SaveDecisionInput): Promise<FencedResult<typeof schema.decisions.$inferSelect>> {
    return this.db.transaction(async (tx) => {
      const [tick] = await tx.select().from(schema.ticks)
        .where(and(eq(schema.ticks.id, input.tickId), eq(schema.ticks.claimToken, claimToken))).for("update");
      if (!tick || tick.state === "completed" || tick.state === "skipped") return { status: "lost_lease" };
      const [inserted] = await tx.insert(schema.decisions).values(input).onConflictDoNothing().returning();
      const [decision] = inserted ? [inserted] : await tx.select().from(schema.decisions).where(and(
        eq(schema.decisions.tickId, input.tickId), eq(schema.decisions.matchFighterId, input.matchFighterId),
      ));
      const [stored] = await tx.select({ value: count() }).from(schema.decisions)
        .where(eq(schema.decisions.tickId, input.tickId));
      if (stored.value === 2) {
        await tx.update(schema.ticks).set({ state: "decisions_ready", updatedAt: new Date() })
          .where(and(eq(schema.ticks.id, input.tickId), eq(schema.ticks.claimToken, claimToken), ne(schema.ticks.state, "completed")));
      }
      return { status: "applied", value: decision };
    });
  }

  async verifyClaim(tickId: string, claimToken: string): Promise<boolean> {
    const [tick] = await this.db.select({ id: schema.ticks.id }).from(schema.ticks).where(and(
      eq(schema.ticks.id, tickId), eq(schema.ticks.claimToken, claimToken), ne(schema.ticks.state, "completed"), ne(schema.ticks.state, "skipped"),
    ));
    return Boolean(tick);
  }

  async recordTickFailure(
    tickId: string,
    claimToken: string,
    error: StoredTickError,
    retryable: boolean,
  ): Promise<FencedResult<typeof schema.ticks.$inferSelect>> {
    const [stored] = await this.db.update(schema.ticks)
      .set({ error, ...(retryable ? {} : { state: "failed" as const }), updatedAt: new Date() })
      .where(and(
        eq(schema.ticks.id, tickId),
        eq(schema.ticks.claimToken, claimToken),
        inArray(schema.ticks.state, ["claimed", "snapshot_ready", "decisions_ready"]),
      ))
      .returning();
    return stored ? { status: "applied", value: stored } : { status: "lost_lease" };
  }

  async getMissingDecisions(tickId: string, claimToken: string): Promise<FencedResult<RunnableFighter[]>> {
    const [tick] = await this.db.select().from(schema.ticks).where(and(eq(schema.ticks.id, tickId), eq(schema.ticks.claimToken, claimToken)));
    if (!tick || !tick.decisionContext || tick.state === "completed") return { status: "lost_lease" };
    const fighters = await this.db.select().from(schema.matchFighters)
      .where(eq(schema.matchFighters.matchId, tick.matchId)).orderBy(asc(schema.matchFighters.id));
    const stored = await this.db.select({ fighterId: schema.decisions.matchFighterId })
      .from(schema.decisions).where(eq(schema.decisions.tickId, tickId));
    const storedIds = new Set(stored.map(({ fighterId }) => fighterId));
    const portfolios = new Map(await Promise.all(fighters.map(async (fighter) => [fighter.id, await this.loadPortfolio(fighter.id)] as const)));
    const context = tick.decisionContext as DecisionContext;
    const value = await Promise.all(fighters.filter(({ id }) => !storedIds.has(id)).map(async (fighter) => {
      const opponent = fighters.find(({ id }) => id !== fighter.id)!;
      const portfolio = portfolios.get(fighter.id)!;
      const ownState = await this.loadPromptOwnState(fighter.id, portfolio, tick.snapshot as MarketSnapshot);
      const opponentPreviousPublicState = context.publicStates[opponent.id];
      return {
        id: fighter.id, name: fighter.name, model: fighter.model, personality: fighter.personality,
        strategy: fighter.strategy, promptVersion: fighter.promptVersion, portfolio: ownState,
        opponentPreviousPublicState,
        promptPayload: { snapshot: tick.snapshot, portfolio: ownState, opponentPreviousPublicState },
      };
    }));
    return { status: "applied", value };
  }

  async applyFundingAndLiquidations(tickId: string, claimToken: string, marketSnapshot: MarketSnapshot): Promise<FencedResult<null>> {
    return this.db.transaction(async (tx) => {
      const [tick] = await tx.select().from(schema.ticks)
        .where(and(eq(schema.ticks.id, tickId), eq(schema.ticks.claimToken, claimToken))).for("update");
      if (!tick || tick.state === "completed" || tick.state === "skipped") return { status: "lost_lease" };
      const fighters = await tx.select().from(schema.matchFighters)
        .where(eq(schema.matchFighters.matchId, tick.matchId)).orderBy(asc(schema.matchFighters.id)).for("update");
      await tx.select().from(schema.positions)
        .where(inArray(schema.positions.matchFighterId, fighters.map(({ id }) => id)))
        .orderBy(asc(schema.positions.id)).for("update");
      const fundingHour = canonicalFundingHour(marketSnapshot.capturedAt);
      for (const fighter of fighters) {
        const [claimedFundingHour] = await tx.insert(schema.fundingHourProcessings).values({
          matchFighterId: fighter.id,
          tickId,
          fundingHour,
        }).onConflictDoNothing().returning({ id: schema.fundingHourProcessings.id });
        const snapshot = settlementSnapshot(
          marketSnapshot,
          false,
          claimedFundingHour ? fundingHour.toISOString() : undefined,
        );
        const result = settleDecision(await this.loadPortfolio(fighter.id, tx), snapshot, holdDecision(), { matchFighterId: fighter.id, tickId });
        await this.persistSettlement(fighter.id, tickId, result, snapshot, tx);
      }
      return { status: "applied", value: null };
    });
  }

  async settleAndComplete(tickId: string, claimToken: string): Promise<FencedResult<typeof schema.ticks.$inferSelect>> {
    return this.db.transaction(async (tx) => {
      const [tick] = await tx.select().from(schema.ticks)
        .where(and(eq(schema.ticks.id, tickId), eq(schema.ticks.claimToken, claimToken))).for("update");
      if (!tick || tick.state === "completed" || tick.state === "skipped") return { status: "lost_lease" };
      if (!tick.snapshot) throw new Error("Cannot settle without a snapshot");
      const fighters = await tx.select().from(schema.matchFighters)
        .where(eq(schema.matchFighters.matchId, tick.matchId)).orderBy(asc(schema.matchFighters.id)).for("update");
      await tx.select().from(schema.positions)
        .where(inArray(schema.positions.matchFighterId, fighters.map(({ id }) => id)))
        .orderBy(asc(schema.positions.id)).for("update");
      const saved = await tx.select().from(schema.decisions)
        .where(eq(schema.decisions.tickId, tickId)).orderBy(asc(schema.decisions.matchFighterId));
      if (saved.length !== fighters.length) throw new Error("Cannot settle before both decisions are stored");
      const final = tick.sequence === MATCH_TICKS - 1;
      for (const fighter of fighters) {
        const row = saved.find(({ matchFighterId }) => matchFighterId === fighter.id)!;
        const decision = row.state === "valid" ? row.parsedPayload as Decision : holdDecision();
        const snapshot = settlementSnapshot(tick.snapshot as MarketSnapshot, final);
        const result = settleDecision(await this.loadPortfolio(fighter.id, tx), snapshot, decision, { matchFighterId: fighter.id, tickId });
        await this.persistSettlement(fighter.id, tickId, result, snapshot, tx, row.id, decision);
      }
      const settledFighters = await tx.select().from(schema.matchFighters)
        .where(eq(schema.matchFighters.matchId, tick.matchId)).orderBy(asc(schema.matchFighters.id));
      await tx.insert(schema.fighterEquityCheckpoints).values(settledFighters.map((fighter) => ({
        matchFighterId: fighter.id,
        tickId,
        equity: fighter.equity,
      }))).onConflictDoNothing();
      if (final) {
        const [left, right] = settledFighters;
        const comparison = D(left.equity).comparedTo(right.equity);
        const winnerMatchFighterId = comparison === 0 ? null : comparison > 0 ? left.id : right.id;
        await tx.update(schema.matches).set({
          state: "completed", winnerMatchFighterId,
          finalValues: Object.fromEntries(settledFighters.map(({ id, equity }) => [id, equity])),
          updatedAt: new Date(),
        }).where(eq(schema.matches.id, tick.matchId));
      }
      const [completed] = await tx.update(schema.ticks)
        .set({ state: "completed", completedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(schema.ticks.id, tickId), eq(schema.ticks.claimToken, claimToken), ne(schema.ticks.state, "completed"))).returning();
      return { status: "applied", value: completed ?? tick };
    });
  }

  private async loadPortfolio(fighterId: string, db: RepositoryDb = this.db): Promise<Portfolio> {
    const [fighter] = await db.select().from(schema.matchFighters).where(eq(schema.matchFighters.id, fighterId));
    const open = await db.select().from(schema.positions)
      .where(and(eq(schema.positions.matchFighterId, fighterId), eq(schema.positions.status, "open"))).orderBy(asc(schema.positions.id));
    const events = await db.select().from(schema.accountEvents).where(eq(schema.accountEvents.matchFighterId, fighterId));
    const appliedFundingKeys = events.filter(({ type }) => type === "funding")
      .map(({ metadata }) => (metadata as { fundingKey?: string }).fundingKey).filter((value): value is string => Boolean(value));
    return {
      cash: fighter.freeCash,
      positions: open.map((position) => ({ id: position.id, market: position.market, side: position.side as "long" | "short", quantity: position.quantity, entryPrice: position.entryPrice, initialMargin: position.initialMargin, leverage: Number(position.leverage), cumulativeFunding: position.accumulatedFunding })),
      appliedFundingKeys,
      nextPositionSequence: events.filter(({ type }) => type === "position_opened").length,
    };
  }

  private async persistSettlement(
    fighterId: string,
    tickId: string,
    result: SettlementResult,
    snapshot: Snapshot,
    db: RepositoryDb = this.db,
    decisionId?: string,
    decision?: Decision,
  ) {
    for (const event of result.accountEvents) {
      const existing = await db.select().from(schema.positions).where(eq(schema.positions.id, event.position.id));
      if (event.type === "position_opened" && existing.length === 0) {
        await db.insert(schema.positions).values({ id: event.position.id, matchFighterId: fighterId, market: event.position.market, side: event.position.side, quantity: event.position.quantity, entryPrice: event.position.entryPrice, initialMargin: event.position.initialMargin, leverage: String(event.position.leverage), accumulatedFunding: event.position.cumulativeFunding, openedAt: new Date() }).onConflictDoNothing();
      } else if (existing.length) {
        const status = event.type === "funding" ? "open" : event.type === "liquidation" ? "liquidated" : event.type === "final_settlement" ? "final_settlement" : "closed";
        await db.update(schema.positions).set({
          accumulatedFunding: event.position.cumulativeFunding,
          status,
          ...(status === "open" ? {} : {
            closedAt: new Date(),
            realizedPnl: event.metadata.realizedPnl ?? "0",
          }),
          updatedAt: new Date(),
        }).where(eq(schema.positions.id, event.position.id));
      }
      await db.insert(schema.accountEvents).values({ matchFighterId: fighterId, tickId, positionId: event.position.id, type: event.type, amount: event.amount, balanceAfter: event.balanceAfter, idempotencyKey: event.idempotencyKey, fundingHour: event.metadata.fundingHour ? new Date(event.metadata.fundingHour) : null, metadata: event.metadata }).onConflictDoNothing();
    }
    await db.update(schema.matchFighters).set({ freeCash: result.portfolio.cash, equity: portfolioEquity(result.portfolio, snapshot), updatedAt: new Date() }).where(eq(schema.matchFighters.id, fighterId));
    if (decisionId && decision) {
      const persistedEvents = result.accountEvents.length === 0 ? [] : await db.select({
        id: schema.accountEvents.id,
        idempotencyKey: schema.accountEvents.idempotencyKey,
      }).from(schema.accountEvents).where(inArray(
        schema.accountEvents.idempotencyKey,
        result.accountEvents.map(({ idempotencyKey }) => idempotencyKey),
      ));
      const eventIdByKey = new Map(persistedEvents.map(({ idempotencyKey, id }) => [idempotencyKey, id]));
      for (const [orderIndex, order] of decision.orders.entries()) {
        const fill = result.fills.find((candidate) => candidate.orderIndex === orderIndex);
        const rejection = result.rejections.find((candidate) => candidate.orderIndex === orderIndex);
        const eventType = fill?.action === "open" ? "position_opened" : fill?.action === "close" ? "position_closed" : null;
        const event = eventType
          ? result.accountEvents.find((candidate) => candidate.type === eventType && candidate.market === order.market)
          : undefined;
        await db.insert(schema.orders).values({
          decisionId,
          matchFighterId: fighterId,
          orderIndex,
          market: order.market,
          action: order.action,
          side: order.action === "open" ? order.side : null,
          requestedMargin: order.action === "open" ? String(order.margin_usd) : null,
          requestedLeverage: order.action === "open" ? String(order.leverage) : null,
          quantity: fill?.quantity,
          status: fill ? "filled" : "rejected",
          rejectionReason: rejection?.code,
          positionId: event?.position.id,
          accountEventId: event ? eventIdByKey.get(event.idempotencyKey) : undefined,
        }).onConflictDoNothing();
      }
    }
  }

  async settleTick(input: SettleTickInput) {
    return this.db.transaction(async (tx) => {
      const [tick] = await tx
        .select()
        .from(schema.ticks)
        .where(and(eq(schema.ticks.id, input.tickId), eq(schema.ticks.claimToken, input.claimToken)))
        .for("update");
      if (!tick || tick.state === "completed") return { status: "lost_lease" } as const;
      const [completed] = await tx
        .update(schema.ticks)
        .set({ state: "completed", completedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(schema.ticks.id, input.tickId), eq(schema.ticks.claimToken, input.claimToken)))
        .returning();
      return { status: "applied", value: completed } as const;
    });
  }

  private async loadPromptOwnState(fighterId: string, portfolio: Portfolio, snapshot: MarketSnapshot) {
    const events = await this.db.select().from(schema.accountEvents)
      .where(eq(schema.accountEvents.matchFighterId, fighterId)).orderBy(desc(schema.accountEvents.createdAt));
    const recentOrders = await this.db.select().from(schema.orders)
      .where(eq(schema.orders.matchFighterId, fighterId)).orderBy(desc(schema.orders.createdAt)).limit(5);
    const [fighter] = await this.db.select().from(schema.matchFighters).where(eq(schema.matchFighters.id, fighterId));
    const [latestRejected] = await this.db.select().from(schema.orders).where(and(
      eq(schema.orders.matchFighterId, fighterId), eq(schema.orders.status, "rejected"),
    )).orderBy(desc(schema.orders.createdAt)).limit(1);
    const [latestModelError] = await this.db.select().from(schema.decisions).where(and(
      eq(schema.decisions.matchFighterId, fighterId), ne(schema.decisions.state, "valid"),
    )).orderBy(desc(schema.decisions.createdAt)).limit(1);
    const domainSnapshot = settlementSnapshot(snapshot, false);
    const fees = events.reduce((total, event) => total
      .add(metadataAmount(event.metadata, "openingFee")).add(metadataAmount(event.metadata, "closingFee")), D(0));
    const funding = events.filter(({ type }) => type === "funding").reduce((total, event) => total.add(event.amount), D(0));
    return {
      ...portfolio,
      equity: portfolioEquity(portfolio, domainSnapshot),
      fees: canonical(fees),
      funding: canonical(funding),
      recentPublicActions: [
        ...recentOrders.map((order) => ({
          occurredAt: order.createdAt.toISOString(), type: "order", action: order.action,
          market: order.market, status: order.status, rejectionReason: order.rejectionReason,
        })),
        ...events.slice(0, 5).map((event) => ({
          occurredAt: event.createdAt.toISOString(), type: event.type, amount: event.amount,
          positionId: event.positionId,
        })),
      ].sort((left, right) => right.occurredAt.localeCompare(left.occurredAt)).slice(0, 5),
      latestRejection: latestRejected?.rejectionReason ?? null,
      latestModelError: latestModelError?.state ?? null,
      storedEquity: fighter.equity,
    };
  }

  async listTicks(matchId: string) {
    return this.db
      .select()
      .from(schema.ticks)
      .where(eq(schema.ticks.matchId, matchId))
      .orderBy(asc(schema.ticks.sequence));
  }
}

function holdDecision(): Decision {
  return { orders: [], reasoning: "hold", trashtalk: "hold" };
}

function settlementSnapshot(snapshot: MarketSnapshot, final: boolean, fundingHour?: string): Snapshot {
  return {
    markets: Object.fromEntries(Object.entries(snapshot.markets).map(([market, value]) => [market, {
      mark: value.mark,
      ...(value.fundingRate == null ? {} : { fundingRate: value.fundingRate }),
      sizeDecimals: value.sizeDecimals,
    }])),
    ...(fundingHour ? { fundingHour } : {}),
    ...(final ? { final: true } : {}),
  };
}

function canonicalFundingHour(capturedAt: string): Date {
  const fundingHour = new Date(capturedAt);
  fundingHour.setUTCMinutes(0, 0, 0);
  return fundingHour;
}

function metadataAmount(metadata: unknown, key: string): string {
  if (metadata && typeof metadata === "object") {
    const value = (metadata as Record<string, unknown>)[key];
    if (typeof value === "string") return value;
  }
  return "0";
}

function portfolioEquity(portfolio: Portfolio, snapshot: Snapshot): string {
  return canonical(portfolio.positions.reduce((total, position) => {
    const market = snapshot.markets[position.market];
    return market ? total.add(valuePosition({ ...position, mark: market.mark }).equity) : total;
  }, D(portfolio.cash)));
}
