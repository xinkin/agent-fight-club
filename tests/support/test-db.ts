import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { sql } from "drizzle-orm";
import * as schema from "@/db/schema";

export function makeTestDb() {
  return drizzle(new PGlite(), { schema });
}

export async function migrateTestDb(db: ReturnType<typeof makeTestDb>) {
  await db.execute(sql.raw("DROP SCHEMA public CASCADE"));
  await db.execute(sql.raw("CREATE SCHEMA public"));
  await db.execute(sql.raw("DROP SCHEMA IF EXISTS drizzle CASCADE"));
  await migrate(db, { migrationsFolder: "drizzle" });
}

export async function seedTestFighterTemplates(db: ReturnType<typeof makeTestDb>) {
  return db
    .insert(schema.fighterTemplates)
    .values([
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
    ])
    .returning();
}
