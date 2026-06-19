import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "./schema";

export function createDb(connectionString: string) {
  const client = postgres(connectionString, { prepare: false, max: 5 });
  return drizzle(client, { schema });
}

export type Db = ReturnType<typeof createDb>;

let productionDb: Db | undefined;

export function getDb(connectionString: string): Db {
  productionDb ??= createDb(connectionString);
  return productionDb;
}
