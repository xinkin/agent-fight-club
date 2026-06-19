import { and, asc, count, eq, inArray, lte, ne, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema";

const MATCH_TICKS = 7 * 24 * 2;
const TICK_INTERVAL_MS = 30 * 60 * 1000;

type RepositoryDb = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface CreateMatchInput {
  startsAt: Date;
  fighterTemplateIds: readonly [string, string] | readonly string[];
  markets: readonly string[];
  startingCapital?: string;
  rulesetVersion?: string;
}

export type SaveDecisionInput = typeof schema.decisions.$inferInsert;

export interface SettleTickInput {
  tickId: string;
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

      const startingCapital = input.startingCapital ?? "10000";
      const [match] = await tx
        .insert(schema.matches)
        .values({
          startsAt: input.startsAt,
          endsAt: new Date(input.startsAt.getTime() + 7 * 24 * 60 * 60 * 1000),
          startingCapital,
          rulesetVersion: input.rulesetVersion ?? "v1",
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
    const [decision] = await this.db
      .insert(schema.decisions)
      .values(input)
      .onConflictDoUpdate({
        target: [schema.decisions.tickId, schema.decisions.matchFighterId],
        set: {
          state: input.state,
          rawOutput: input.rawOutput,
          parsedPayload: input.parsedPayload,
          promptPayload: input.promptPayload,
          publicReasoning: input.publicReasoning,
          trashTalk: input.trashTalk,
          latencyMs: input.latencyMs,
          providerMetadata: input.providerMetadata,
        },
      })
      .returning();
    return decision;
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
