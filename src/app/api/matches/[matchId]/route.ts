import { getDb } from "@/db/client";
import { ArenaReadService, type ArenaDto } from "@/services/read-models";

export const dynamic = "force-dynamic";
const CACHE_CONTROL = "public, max-age=5, stale-while-revalidate=10";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface ArenaReader {
  getArena(matchId: string): Promise<ArenaDto | null>;
}

interface RouteContext {
  params: Promise<{ matchId: string }>;
}

export function createMatchHandler(service: ArenaReader) {
  return async (_request: Request, context: RouteContext): Promise<Response> => {
    const { matchId } = await context.params;
    const arena = UUID.test(matchId) ? await service.getArena(matchId) : null;
    return Response.json(arena ?? { error: "match_not_found" }, {
      status: arena ? 200 : 404,
      headers: { "Cache-Control": CACHE_CONTROL },
    });
  };
}

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) return Response.json({ error: "service_unavailable" }, { status: 503 });
  return createMatchHandler(new ArenaReadService(getDb(databaseUrl)))(request, context);
}
