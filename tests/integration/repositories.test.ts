import { beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { MatchRepository } from "@/db/repositories";
import { matchFighters, matchMarkets, matches, positions, ticks } from "@/db/schema";
import { ArenaReadService } from "@/services/read-models";
import {
  makeTestDb,
  migrateTestDb,
  seedTestFighterTemplates,
} from "../support/test-db";

const frozenMarkets = () => ["BTC", "ETH", ...Array.from({ length: 18 }, (_, i) => `M${i}`)]
  .map((market) => ({ market, sizeDecimals: 2 }));

describe("MatchRepository", () => {
  const db = makeTestDb();
  const repo = new MatchRepository(db);

  beforeEach(async () => migrateTestDb(db));

  it("creates a seven-day match with frozen fighters, markets, and 336 ticks", async () => {
    const [fighterA, fighterB] = await seedTestFighterTemplates(db);
    const markets = ["BTC", "ETH", ...Array.from({ length: 18 }, (_, i) => `M${i}`)]
      .map((market, index) => ({ market, sizeDecimals: index + 1 }));

    const match = await repo.createMatch({
      startsAt: new Date("2026-07-01T00:00:00Z"),
      fighterTemplateIds: [fighterA.id, fighterB.id],
      markets,
    });

    const createdTicks = await db
      .select()
      .from(ticks)
      .where(eq(ticks.matchId, match.id))
      .orderBy(asc(ticks.sequence));
    const frozenFighters = await db
      .select()
      .from(matchFighters)
      .where(eq(matchFighters.matchId, match.id));

    expect(match.startingCapital).toBe("1000.000000000000");
    expect(match.endsAt).toEqual(new Date("2026-07-08T00:00:00Z"));
    expect(createdTicks).toHaveLength(336);
    expect(createdTicks[0].scheduledAt).toEqual(match.startsAt);
    expect(
      createdTicks.every(
        (tick, sequence) =>
          tick.sequence === sequence &&
          tick.scheduledAt.getTime() === match.startsAt.getTime() + sequence * 30 * 60 * 1000,
      ),
    ).toBe(true);
    expect(createdTicks.at(-1)?.scheduledAt).toEqual(new Date("2026-07-07T23:30:00Z"));
    expect(frozenFighters).toHaveLength(2);
    expect(frozenFighters.map(({ freeCash }) => freeCash)).toEqual([
      "1000.000000000000",
      "1000.000000000000",
    ]);
    expect(frozenFighters.map(({ equity }) => equity)).toEqual([
      "1000.000000000000",
      "1000.000000000000",
    ]);
    expect(
      frozenFighters
        .map(({ templateSnapshot }) => templateSnapshot as { slug: string })
        .sort((a, b) => a.slug.localeCompare(b.slug)),
    ).toEqual([
      {
        slug: "test-a",
        name: "Test A",
        model: "provider/model-a",
        personality: "Fast",
        strategy: "Momentum",
        promptVersion: "v1",
      },
      {
        slug: "test-b",
        name: "Test B",
        model: "provider/model-b",
        personality: "Patient",
        strategy: "Mean reversion",
        promptVersion: "v1",
      },
    ]);
    expect(await db.select().from(matchMarkets).where(eq(matchMarkets.matchId, match.id))).toEqual(
      expect.arrayContaining([expect.objectContaining({ market: "BTC", sizeDecimals: 1 })]),
    );
  });

  it("captures opponent position and total PnL from the previous completed tick", async () => {
    const [a, b] = await seedTestFighterTemplates(db);
    const match = await repo.createMatch({
      startsAt: new Date("2026-07-01T00:00:00Z"), fighterTemplateIds: [a.id, b.id],
      markets: frozenMarkets(),
    });
    const matchTicks = await repo.listTicks(match.id);
    await db.update(ticks).set({ state: "completed", snapshot: {
      capturedAt: "2026-07-01T00:00:00.000Z",
      markets: { BTC: { mark: "120", fundingRate: "0", dayVolume: "1", openInterest: "1", sizeDecimals: 2, return30m: "0", return4h: "0", return24h: "0" } },
    } }).where(eq(ticks.id, matchTicks[0].id));
    const fighters = await db.select().from(matchFighters).where(eq(matchFighters.matchId, match.id));
    await db.update(matchFighters).set({ equity: "1020" }).where(eq(matchFighters.id, fighters[0].id));
    await db.insert(positions).values({
      matchFighterId: fighters[0].id, market: "BTC", side: "long", quantity: "1", entryPrice: "100",
      initialMargin: "100", leverage: "1", openedAt: match.startsAt,
    });
    const claimed = await repo.claimLatestDueTick(new Date("2026-07-01T00:30:00Z"));
    if (!claimed?.claimToken) throw new Error("expected claim");
    const context = await repo.captureDecisionContext(claimed.id, claimed.claimToken);
    expect(context).toMatchObject({ status: "applied", value: { publicStates: {
      [fighters[0].id]: { equity: "1020.000000000000", pnl: "20", positions: [{ pnl: "20", mark: "120" }] },
    } } });
  });

  it("allows only one scheduled or active v1 match at a time", async () => {
    const [fighterA, fighterB] = await seedTestFighterTemplates(db);
    const input = {
      startsAt: new Date("2026-07-01T00:00:00Z"),
      fighterTemplateIds: [fighterA.id, fighterB.id],
      markets: frozenMarkets(),
    };
    const first = await repo.createMatch(input);

    await expect(repo.createMatch({ ...input, startsAt: new Date("2026-08-01T00:00:00Z") })).rejects.toThrow();

    await db.update(matches).set({ state: "active" }).where(eq(matches.id, first.id));
    await expect(repo.createMatch({ ...input, startsAt: new Date("2026-08-01T00:00:00Z") })).rejects.toThrow();

    await db.update(matches).set({ state: "completed" }).where(eq(matches.id, first.id));
    await expect(
      repo.createMatch({ ...input, startsAt: new Date("2026-08-01T00:00:00Z") }),
    ).resolves.toMatchObject({ state: "scheduled" });
  });

  it("activates a scheduled match only when its first due tick is successfully claimed", async () => {
    const [fighterA, fighterB] = await seedTestFighterTemplates(db);
    const match = await repo.createMatch({
      startsAt: new Date("2026-07-01T00:00:00Z"),
      fighterTemplateIds: [fighterA.id, fighterB.id],
      markets: frozenMarkets(),
    });
    const reads = new ArenaReadService(db);

    expect((await db.select().from(matches).where(eq(matches.id, match.id)))[0].state).toBe("scheduled");
    await expect(repo.claimLatestDueTick(new Date("2026-06-30T23:59:00Z"))).resolves.toBeNull();
    expect((await db.select().from(matches).where(eq(matches.id, match.id)))[0].state).toBe("scheduled");
    await expect(reads.getCurrentArena()).resolves.toBeNull();

    await expect(repo.claimLatestDueTick(match.startsAt)).resolves.toMatchObject({ sequence: 0, state: "claimed" });
    expect((await db.select().from(matches).where(eq(matches.id, match.id)))[0].state).toBe("active");
    expect((await reads.getCurrentArena())?.match.id).toBe(match.id);
  });

  it("skips older overdue ticks and allows only one worker to claim the latest", async () => {
    const [fighterA, fighterB] = await seedTestFighterTemplates(db);
    const match = await repo.createMatch({
      startsAt: new Date("2026-07-01T00:00:00Z"),
      fighterTemplateIds: [fighterA.id, fighterB.id],
      markets: frozenMarkets(),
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
