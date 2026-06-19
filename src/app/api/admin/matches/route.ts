import { z } from "zod";
import { getDb, type Db } from "@/db/client";
import { MatchRepository, type CreateMatchInput } from "@/db/repositories";
import { hasAdminBearer } from "@/lib/auth";
import { parseEnv } from "@/lib/env";
import { HyperliquidClient, selectMatchMarkets, type MarketContext } from "@/services/hyperliquid";

const createMatchSchema = z.object({
  fighterTemplateIds: z.tuple([z.string().uuid(), z.string().uuid()]).refine(([left, right]) => left !== right),
  startsAt: z.iso.datetime({ offset: true }).refine((value) => {
    const date = new Date(value);
    return [0, 30].includes(date.getUTCMinutes())
      && date.getUTCSeconds() === 0
      && date.getUTCMilliseconds() === 0;
  }),
}).strict();

interface MatchWriter {
  createMatch(input: CreateMatchInput): Promise<{ id: string; state: string; startsAt: Date; endsAt: Date }>;
}

interface MarketProvider {
  getEligibleMarkets(): Promise<MarketContext[]>;
}

export function createAdminMatchesHandler(dependencies: {
  secret: string;
  repository: MatchWriter;
  marketProvider: MarketProvider;
}) {
  return async (request: Request): Promise<Response> => {
    if (!hasAdminBearer(request, dependencies.secret)) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }
    const parsed = createMatchSchema.safeParse(payload);
    if (!parsed.success) {
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }

    try {
      const markets = selectMatchMarkets(await dependencies.marketProvider.getEligibleMarkets());
      const match = await dependencies.repository.createMatch({
        fighterTemplateIds: parsed.data.fighterTemplateIds,
        startsAt: new Date(parsed.data.startsAt),
        markets: markets.map(({ market }) => market),
      });
      return Response.json({
        matchId: match.id,
        state: match.state,
        startsAt: match.startsAt.toISOString(),
        endsAt: match.endsAt.toISOString(),
      }, { status: 201 });
    } catch (error) {
      if (isActiveMatchConflict(error)) {
        return Response.json({ error: "match_conflict" }, { status: 409 });
      }
      return Response.json({ error: "match_creation_failed" }, { status: 503 });
    }
  };
}

type ParsedEnv = ReturnType<typeof parseEnv>;

export function createAdminPost(dependencies: {
  adminSecret: () => string;
  readEnv: () => ParsedEnv;
  getDb: (connectionString: string) => Db;
  marketProvider: () => MarketProvider;
}) {
  return async (request: Request): Promise<Response> => {
    const secret = dependencies.adminSecret();
    const authorized = hasAdminBearer(request, secret);
    if (secret.length === 0 || !authorized) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const values = dependencies.readEnv();
    return createAdminMatchesHandler({
      secret,
      repository: new MatchRepository(dependencies.getDb(values.DATABASE_URL)),
      marketProvider: dependencies.marketProvider(),
    })(request);
  };
}

export const POST = createAdminPost({
  adminSecret: () => process.env.ADMIN_SECRET ?? "",
  readEnv: () => parseEnv(process.env),
  getDb,
  marketProvider: () => new HyperliquidClient(),
});

function isActiveMatchConflict(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const value = error as { code?: unknown; constraint_name?: unknown; constraint?: unknown };
  return value.code === "23505"
    && (value.constraint_name === "matches_one_active_v1_unique" || value.constraint === "matches_one_active_v1_unique");
}
