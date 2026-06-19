import { eq } from "drizzle-orm";
import { verifySignatureAppRouter, type VerifySignatureConfig } from "@upstash/qstash/nextjs";
import { createDb } from "@/db/client";
import { MatchRepository } from "@/db/repositories";
import { matchMarkets } from "@/db/schema";
import { parseEnv } from "@/lib/env";
import { HyperliquidClient } from "@/services/hyperliquid";
import { MatchRunner, type RunResult } from "@/services/match-runner";
import { OpenRouterClient } from "@/services/openrouter";
import { SnapshotService } from "@/services/snapshots";

interface TickRunner {
  runDueTick(now: Date): Promise<RunResult>;
}

export function createCronTickHandler(dependencies: { runner: TickRunner; now?: () => Date }) {
  return async (request: Request): Promise<Response> => {
    void request;
    try {
      const result = await dependencies.runner.runDueTick(dependencies.now?.() ?? new Date());
      return Response.json(result);
    } catch {
      return retryableFailureResponse();
    }
  };
}

export function withQStashVerification(
  handler: (request: Request) => Response | Promise<Response>,
  config: VerifySignatureConfig,
) {
  const verified = verifySignatureAppRouter(handler, config);
  return async (request: Request): Promise<Response> => {
    try {
      const response = await verified(request);
      if (response.status === 403) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      return response;
    } catch {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
  };
}

export async function POST(request: Request): Promise<Response> {
  const values = parseEnv(process.env);
  return withQStashVerification(async (verifiedRequest) => {
    try {
      const db = createDb(values.DATABASE_URL);
      const repository = new MatchRepository(db);
      const hyperliquid = new HyperliquidClient();
      const snapshots = new SnapshotService(hyperliquid, {
        getMatchMarkets: (matchId) => db
          .select({ market: matchMarkets.market, sizeDecimals: matchMarkets.sizeDecimals })
          .from(matchMarkets)
          .where(eq(matchMarkets.matchId, matchId)),
      });
      const runner = new MatchRunner(
        repository,
        snapshots,
        new OpenRouterClient({ apiKey: values.OPENROUTER_API_KEY }),
      );
      return createCronTickHandler({ runner })(verifiedRequest);
    } catch {
      return retryableFailureResponse();
    }
  }, {
    currentSigningKey: values.QSTASH_CURRENT_SIGNING_KEY,
    nextSigningKey: values.QSTASH_NEXT_SIGNING_KEY,
  })(request);
}

function retryableFailureResponse(): Response {
  return Response.json(
    { status: "retryable_failure", category: "infrastructure" },
    { status: 503 },
  );
}
