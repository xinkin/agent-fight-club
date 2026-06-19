import { pathToFileURL } from "node:url";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { createDb } from "./client";
import * as schema from "./schema";

function requiredSeedEnv(name: "FIGHTER_DEGEN_MODEL" | "FIGHTER_BOOMER_MODEL") {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export const initialFighters = [
  {
    slug: "degen",
    name: "Degen",
    model: requiredSeedEnv("FIGHTER_DEGEN_MODEL"),
    personality: "Cocky, impulsive, funny, and concise.",
    strategy: "Favor momentum, accept volatility, and use larger allowed leverage when evidence supports it.",
    promptVersion: "v1",
  },
  {
    slug: "boomer",
    name: "Boomer",
    model: requiredSeedEnv("FIGHTER_BOOMER_MODEL"),
    personality: "Smug, patient, risk-aware, and concise.",
    strategy: "Favor mean reversion, funding awareness, capital preservation, and lower leverage.",
    promptVersion: "v1",
  },
] as const;

if (initialFighters[0].model === initialFighters[1].model) {
  throw new Error("Fighter model identifiers must differ");
}

export async function seedFighters(
  db: PgDatabase<PgQueryResultHKT, typeof schema>,
  fighters: readonly (typeof initialFighters)[number][] = initialFighters,
) {
  for (const fighter of fighters) {
    await db
      .insert(schema.fighterTemplates)
      .values(fighter)
      .onConflictDoUpdate({
        target: schema.fighterTemplates.slug,
        set: {
          name: fighter.name,
          model: fighter.model,
          personality: fighter.personality,
          strategy: fighter.strategy,
          promptVersion: fighter.promptVersion,
          updatedAt: new Date(),
        },
      });
  }
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const db = createDb(databaseUrl);
  try {
    await seedFighters(db, initialFighters);
  } finally {
    await db.$client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
