import { and, asc, count, eq, inArray, lte, ne, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { settleDecision, type SettlementResult } from "@/domain/settlement";
import { valuePosition } from "@/domain/accounting";
import { canonical, D } from "@/domain/decimal";
import type { Decision, Portfolio, Snapshot } from "@/domain/types";
import type { OpponentPreviousPublicState } from "@/services/prompts";
import type { MarketSnapshot } from "@/services/snapshots";
import * as schema from "./schema";

const MATCH_TICKS = 7 * 24 * 2;
const TICK_INTERVAL_MS = 30 * 60 * 1000;
const CLAIM_LEASE_MS = 5 * 60 * 1000;

type RepositoryDb = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface CreateMatchInput {
  startsAt: Date;
  fighterTemplateIds: readonly [string, string] | readonly string[];
  markets: readonly string[];
}

export type SaveDecisionInput = typeof schema.decisions.$inferInsert;

export interface SettleTickInput {
  tickId: string;
}

export interface RunnableFighter {
  id: string;
  name: string;
  model: string;
  personality: string;
  strategy: string;
  promptVersion: string;
  portfolio: Portfolio;
  opponentPreviousPublicState: OpponentPreviousPublicState;
  promptPayload: Record<string, unknown>;
}

export class MatchRepository {
  constructor(private readonly db: RepositoryDb) {}

  async createMatch(input: CreateMatchInput) {
    if (input.fighterTemplateIds.length !== 2 || new Set(input.fighterTemplateIds).size !== 2) {
      throw new Error("A match requires exactly two distinct fighter templates");
    }
    if (input.markets.length !== 20 || new Set(input.markets).size !== 20) {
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
        input.markets.map((market) => ({ matchId: match.id, market })),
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
    return this.db.transaction(async (tx) => {
      const [resumable] = await tx.select().from(schema.ticks)
        .where(and(
          inArray(schema.ticks.state, ["claimed", "snapshot_ready", "decisions_ready"]),
          lte(schema.ticks.scheduledAt, now),
          lte(schema.ticks.claimedAt, new Date(now.getTime() - CLAIM_LEASE_MS)),
        ))
        .orderBy(sql`${schema.ticks.scheduledAt} DESC`, sql`${schema.ticks.sequence} DESC`)
        .limit(1).for("update", { skipLocked: true });
      if (resumable) {
        const [reclaimed] = await tx.update(schema.ticks)
          .set({ claimedAt: now, updatedAt: now }).where(eq(schema.ticks.id, resumable.id)).returning();
        return reclaimed;
      }
      await tx.execute(sql`
        WITH latest_due AS (
          SELECT id
          FROM ${schema.ticks}
          WHERE ${schema.ticks.state} = 'scheduled'
            AND ${schema.ticks.scheduledAt} <= ${now}
          ORDER BY ${schema.ticks.scheduledAt} DESC, ${schema.ticks.sequence} DESC
          LIMIT 1
        )
        UPDATE ${schema.ticks}
        SET state = 'skipped', updated_at = now()
        WHERE ${schema.ticks.state} = 'scheduled'
          AND ${schema.ticks.scheduledAt} <= ${now}
          AND ${schema.ticks.id} <> (SELECT id FROM latest_due)
      `);

      const [due] = await tx
        .select()
        .from(schema.ticks)
        .where(and(eq(schema.ticks.state, "scheduled"), lte(schema.ticks.scheduledAt, now)))
        .orderBy(sql`${schema.ticks.scheduledAt} DESC`, sql`${schema.ticks.sequence} DESC`)
        .limit(1)
        .for("update", { skipLocked: true });
      if (!due) return null;

      const [claimed] = await tx
        .update(schema.ticks)
        .set({ state: "claimed", claimedAt: now, updatedAt: now })
        .where(and(eq(schema.ticks.id, due.id), eq(schema.ticks.state, "scheduled")))
        .returning();
      return claimed ?? null;
    });
  }

  async saveSnapshot(tickId: string, snapshot: unknown) {
    const [tick] = await this.db
      .update(schema.ticks)
      .set({ snapshot, state: "snapshot_ready", updatedAt: new Date() })
      .where(
        and(
          eq(schema.ticks.id, tickId),
          ne(schema.ticks.state, "completed"),
          ne(schema.ticks.state, "skipped"),
        ),
      )
      .returning();
    return tick ?? null;
  }

  async saveDecision(input: SaveDecisionInput) {
    return this.db.transaction(async (tx) => {
      const [decision] = await tx.insert(schema.decisions).values(input).onConflictDoUpdate({
          target: [schema.decisions.tickId, schema.decisions.matchFighterId],
          set: {
            state: input.state, rawOutput: input.rawOutput, parsedPayload: input.parsedPayload,
            promptPayload: input.promptPayload, publicReasoning: input.publicReasoning,
            trashTalk: input.trashTalk, latencyMs: input.latencyMs,
            providerMetadata: input.providerMetadata,
          },
        }).returning();
      const [stored] = await tx.select({ value: count() }).from(schema.decisions)
        .where(eq(schema.decisions.tickId, input.tickId));
      if (stored.value === 2) {
        await tx.update(schema.ticks).set({ state: "decisions_ready", updatedAt: new Date() })
          .where(and(eq(schema.ticks.id, input.tickId), ne(schema.ticks.state, "completed")));
      }
      return decision;
    });
  }

  async getMissingDecisions(tickId: string): Promise<RunnableFighter[]> {
    const [tick] = await this.db.select().from(schema.ticks).where(eq(schema.ticks.id, tickId));
    if (!tick) throw new Error(`Tick ${tickId} does not exist`);
    const fighters = await this.db.select().from(schema.matchFighters)
      .where(eq(schema.matchFighters.matchId, tick.matchId)).orderBy(asc(schema.matchFighters.id));
    const stored = await this.db.select({ fighterId: schema.decisions.matchFighterId })
      .from(schema.decisions).where(eq(schema.decisions.tickId, tickId));
    const storedIds = new Set(stored.map(({ fighterId }) => fighterId));
    const portfolios = new Map(await Promise.all(fighters.map(async (fighter) => [fighter.id, await this.loadPortfolio(fighter.id)] as const)));
    return fighters.filter(({ id }) => !storedIds.has(id)).map((fighter) => {
      const opponent = fighters.find(({ id }) => id !== fighter.id)!;
      const portfolio = portfolios.get(fighter.id)!;
      const opponentPortfolio = portfolios.get(opponent.id)!;
      const opponentPreviousPublicState: OpponentPreviousPublicState = {
        id: opponent.id, slug: opponent.slug, name: opponent.name, model: opponent.model,
        equity: opponent.equity, positions: opponentPortfolio.positions.map((position) => ({
          market: position.market, side: position.side, leverage: position.leverage,
          entry: position.entryPrice,
          mark: ((tick.snapshot as MarketSnapshot | null)?.markets[position.market]?.mark ?? position.entryPrice),
          pnl: "0",
        })),
      };
      return {
        id: fighter.id, name: fighter.name, model: fighter.model, personality: fighter.personality,
        strategy: fighter.strategy, promptVersion: fighter.promptVersion, portfolio,
        opponentPreviousPublicState,
        promptPayload: { snapshot: tick.snapshot, portfolio, opponentPreviousPublicState },
      };
    });
  }

  async applyFundingAndLiquidations(tickId: string, marketSnapshot: MarketSnapshot) {
    return this.db.transaction(async (tx) => {
      const [tick] = await tx.select().from(schema.ticks).where(eq(schema.ticks.id, tickId)).for("update");
      if (!tick) throw new Error(`Tick ${tickId} does not exist`);
      const fighters = await tx.select().from(schema.matchFighters)
        .where(eq(schema.matchFighters.matchId, tick.matchId)).orderBy(asc(schema.matchFighters.id)).for("update");
      await tx.select().from(schema.positions)
        .where(inArray(schema.positions.matchFighterId, fighters.map(({ id }) => id)))
        .orderBy(asc(schema.positions.id)).for("update");
      const snapshot = settlementSnapshot(marketSnapshot, false);
      for (const fighter of fighters) {
        const result = settleDecision(await this.loadPortfolio(fighter.id, tx), snapshot, holdDecision(), { matchFighterId: fighter.id, tickId });
        await this.persistSettlement(fighter.id, tickId, result, snapshot, tx);
      }
    });
  }

  async settleAndComplete(tickId: string) {
    return this.db.transaction(async (tx) => {
      const [tick] = await tx.select().from(schema.ticks).where(eq(schema.ticks.id, tickId)).for("update");
      if (!tick || tick.state === "completed") return tick ?? null;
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
        await this.persistSettlement(fighter.id, tickId, result, snapshot, tx, row.id);
      }
      if (final) {
        const finalFighters = await tx.select().from(schema.matchFighters)
          .where(eq(schema.matchFighters.matchId, tick.matchId)).orderBy(asc(schema.matchFighters.id));
        const [left, right] = finalFighters;
        const comparison = D(left.equity).comparedTo(right.equity);
        const winnerMatchFighterId = comparison === 0 ? null : comparison > 0 ? left.id : right.id;
        await tx.update(schema.matches).set({
          state: "completed", winnerMatchFighterId,
          finalValues: Object.fromEntries(finalFighters.map(({ id, equity }) => [id, equity])),
          updatedAt: new Date(),
        }).where(eq(schema.matches.id, tick.matchId));
      }
      const [completed] = await tx.update(schema.ticks)
        .set({ state: "completed", completedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(schema.ticks.id, tickId), ne(schema.ticks.state, "completed"))).returning();
      return completed ?? tick;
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

  private async persistSettlement(fighterId: string, tickId: string, result: SettlementResult, snapshot: Snapshot, db: RepositoryDb = this.db, decisionId?: string) {
    for (const event of result.accountEvents) {
      const existing = await db.select().from(schema.positions).where(eq(schema.positions.id, event.position.id));
      if (event.type === "position_opened" && existing.length === 0) {
        await db.insert(schema.positions).values({ id: event.position.id, matchFighterId: fighterId, market: event.position.market, side: event.position.side, quantity: event.position.quantity, entryPrice: event.position.entryPrice, initialMargin: event.position.initialMargin, leverage: String(event.position.leverage), accumulatedFunding: event.position.cumulativeFunding, openedAt: new Date() }).onConflictDoNothing();
      } else if (existing.length) {
        const status = event.type === "funding" ? "open" : event.type === "liquidation" ? "liquidated" : event.type === "final_settlement" ? "final_settlement" : "closed";
        await db.update(schema.positions).set({ accumulatedFunding: event.position.cumulativeFunding, status, ...(status === "open" ? {} : { closedAt: new Date() }), updatedAt: new Date() }).where(eq(schema.positions.id, event.position.id));
      }
      await db.insert(schema.accountEvents).values({ matchFighterId: fighterId, tickId, positionId: event.position.id, type: event.type, amount: event.amount, balanceAfter: event.balanceAfter, idempotencyKey: event.idempotencyKey, fundingHour: event.metadata.fundingHour ? new Date(event.metadata.fundingHour) : null, metadata: event.metadata }).onConflictDoNothing();
    }
    await db.update(schema.matchFighters).set({ freeCash: result.portfolio.cash, equity: portfolioEquity(result.portfolio, snapshot), updatedAt: new Date() }).where(eq(schema.matchFighters.id, fighterId));
    if (decisionId) {
      for (const fill of result.fills) await db.insert(schema.orders).values({ decisionId, matchFighterId: fighterId, market: fill.market, action: fill.action, side: fill.side, quantity: fill.quantity, status: "filled", positionId: result.accountEvents.find(({ market }) => market === fill.market)?.position.id });
      for (const rejection of result.rejections.filter(({ orderIndex }) => orderIndex >= 0)) await db.insert(schema.orders).values({ decisionId, matchFighterId: fighterId, market: rejection.market, action: "rejected", status: "rejected", rejectionReason: rejection.code });
    }
  }

  async settleTick(input: SettleTickInput) {
    return this.db.transaction(async (tx) => {
      const [tick] = await tx
        .select()
        .from(schema.ticks)
        .where(eq(schema.ticks.id, input.tickId))
        .for("update");
      if (!tick || tick.state === "completed") return tick ?? null;
      const [completed] = await tx
        .update(schema.ticks)
        .set({ state: "completed", completedAt: new Date(), updatedAt: new Date() })
        .where(eq(schema.ticks.id, input.tickId))
        .returning();
      return completed;
    });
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

function settlementSnapshot(snapshot: MarketSnapshot, final: boolean): Snapshot {
  const captured = new Date(snapshot.capturedAt);
  const fundingHour = captured.getUTCMinutes() === 0 ? captured.toISOString() : undefined;
  return {
    markets: Object.fromEntries(Object.entries(snapshot.markets).map(([market, value]) => [market, {
      mark: value.mark,
      ...(value.fundingRate == null ? {} : { fundingRate: value.fundingRate }),
    }])),
    ...(fundingHour ? { fundingHour } : {}),
    ...(final ? { final: true } : {}),
  };
}

function portfolioEquity(portfolio: Portfolio, snapshot: Snapshot): string {
  return canonical(portfolio.positions.reduce((total, position) => {
    const market = snapshot.markets[position.market];
    return market ? total.add(valuePosition({ ...position, mark: market.mark }).equity) : total;
  }, D(portfolio.cash)));
}
