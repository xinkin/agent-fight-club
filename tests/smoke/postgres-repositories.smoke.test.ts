import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDb } from "@/db/client";
import { MatchRepository } from "@/db/repositories";
import { fighterTemplates } from "@/db/schema";

const databaseUrl = process.env.DATABASE_URL_TEST;

describe.skipIf(!databaseUrl)("postgres.js repository smoke (requires disposable DATABASE_URL_TEST)", () => {
  const db = createDb(databaseUrl!);
  const repo = new MatchRepository(db);

  beforeAll(async () => {
    // DATABASE_URL_TEST must identify a disposable database: this deliberately resets it.
    await db.$client.unsafe("DROP SCHEMA public CASCADE");
    await db.$client.unsafe("CREATE SCHEMA public");
    await db.$client.unsafe("DROP SCHEMA IF EXISTS drizzle CASCADE");
    await migrate(db, { migrationsFolder: "drizzle" });
  });

  afterAll(async () => {
    await db.$client.end();
  });

  it("migrates, seeds twice, and atomically claims one latest due tick", async () => {
    vi.stubEnv("FIGHTER_DEGEN_MODEL", "smoke/degen");
    vi.stubEnv("FIGHTER_BOOMER_MODEL", "smoke/boomer");
    const { initialFighters, seedFighters } = await import("@/db/seed");
    await seedFighters(db, initialFighters);
    await seedFighters(db, initialFighters);
    const fighters = await db.select().from(fighterTemplates);
    expect(fighters).toHaveLength(2);

    const startsAt = new Date(Date.now() - 30 * 60 * 1000);
    await repo.createMatch({
      startsAt,
      fighterTemplateIds: [fighters[0].id, fighters[1].id],
      markets: ["BTC", "ETH", ...Array.from({ length: 18 }, (_, i) => `M${i}`)]
        .map((market) => ({ market, sizeDecimals: 2 })),
    });
    const [first, second] = await Promise.all([
      repo.claimLatestDueTick(new Date()),
      repo.claimLatestDueTick(new Date()),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    vi.unstubAllEnvs();
  });
});
