import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { MatchRepository } from "@/db/repositories";
import { matchFighters, matchMarkets, ticks } from "@/db/schema";
import {
  makeTestDb,
  migrateTestDb,
  seedTestFighterTemplates,
} from "../support/test-db";

describe("MatchRepository", () => {
  const db = makeTestDb();
  const repo = new MatchRepository(db);

  beforeEach(async () => migrateTestDb(db));

  it("creates a seven-day match with frozen fighters, markets, and 336 ticks", async () => {
    const [fighterA, fighterB] = await seedTestFighterTemplates(db);
    const markets = ["BTC", "ETH", ...Array.from({ length: 18 }, (_, i) => `M${i}`)];

    const match = await repo.createMatch({
      startsAt: new Date("2026-07-01T00:00:00Z"),
      fighterTemplateIds: [fighterA.id, fighterB.id],
      markets,
    });

    expect(await repo.countTicks(match.id)).toBe(336);
    expect(await db.select().from(matchFighters).where(eq(matchFighters.matchId, match.id))).toHaveLength(2);
    expect(await db.select().from(matchMarkets).where(eq(matchMarkets.matchId, match.id))).toHaveLength(20);
  });

  it("skips older overdue ticks and allows only one worker to claim the latest", async () => {
    const [fighterA, fighterB] = await seedTestFighterTemplates(db);
    const match = await repo.createMatch({
      startsAt: new Date("2026-07-01T00:00:00Z"),
      fighterTemplateIds: [fighterA.id, fighterB.id],
      markets: ["BTC", "ETH", ...Array.from({ length: 18 }, (_, i) => `M${i}`)],
    });
    const now = new Date("2026-07-01T00:30:00Z");

    const [a, b] = await Promise.all([
      repo.claimLatestDueTick(now),
      repo.claimLatestDueTick(now),
    ]);

    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect([a, b].find(Boolean)?.sequence).toBe(1);
    const firstTick = await db.query.ticks.findFirst({
      where: eq(ticks.matchId, match.id),
      orderBy: (table, { asc }) => asc(table.sequence),
    });
    expect(firstTick?.state).toBe("skipped");
  });

  it("upserts the two configurable seed fighters idempotently", async () => {
    vi.stubEnv("FIGHTER_DEGEN_MODEL", "provider/degen");
    vi.stubEnv("FIGHTER_BOOMER_MODEL", "provider/boomer");
    const { initialFighters, seedFighters } = await import("@/db/seed");

    await seedFighters(db, initialFighters);
    await seedFighters(db, initialFighters);

    expect(await db.select().from((await import("@/db/schema")).fighterTemplates)).toHaveLength(2);
    vi.unstubAllEnvs();
  });
});
