import { getDb } from "@/db/client";
import { ArenaReadService, type ArenaDto } from "@/services/read-models";

export const dynamic = "force-dynamic";
const CACHE_CONTROL = "public, max-age=5, stale-while-revalidate=10";

interface CurrentArenaReader {
  getCurrentArena(): Promise<ArenaDto | null>;
}

export function createCurrentMatchHandler(service: CurrentArenaReader) {
  return async (): Promise<Response> => {
    const arena = await service.getCurrentArena();
    return Response.json(arena ?? { error: "match_not_found" }, {
      status: arena ? 200 : 404,
      headers: { "Cache-Control": CACHE_CONTROL },
    });
  };
}

export async function GET(): Promise<Response> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) return Response.json({ error: "service_unavailable" }, { status: 503 });
  return createCurrentMatchHandler(new ArenaReadService(getDb(databaseUrl)))();
}
