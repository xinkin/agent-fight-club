import { and, asc, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { createDb, type Db } from "@/db/client";
import { matches, ticks } from "@/db/schema";
import { hasAdminBearer } from "@/lib/auth";
import { parseEnv } from "@/lib/env";

interface OperationalStatus {
  activeMatchId: string | null;
  latestCompletedSequence: number | null;
  nextDueAt: Date | null;
  latestErrorCategory: string | null;
  latestErrorAt: Date | null;
}

interface StatusReader {
  (): Promise<OperationalStatus>;
}

export function createStatusHandler(dependencies: { secret: string; readStatus: StatusReader }) {
  return async (request: Request): Promise<Response> => {
    if (!hasAdminBearer(request, dependencies.secret)) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    try {
      const status = await dependencies.readStatus();
      return Response.json({
        activeMatchId: status.activeMatchId,
        latestCompletedSequence: status.latestCompletedSequence,
        nextDueAt: status.nextDueAt?.toISOString() ?? null,
        latestErrorCategory: status.latestErrorCategory,
        latestErrorAt: status.latestErrorAt?.toISOString() ?? null,
      });
    } catch {
      return Response.json({ error: "status_unavailable" }, { status: 503 });
    }
  };
}

export async function readOperationalStatus(db: Db): Promise<OperationalStatus> {
  const [active] = await db.select({ id: matches.id }).from(matches)
    .where(inArray(matches.state, ["scheduled", "active"]))
    .limit(1);
  if (!active) {
    return {
      activeMatchId: null,
      latestCompletedSequence: null,
      nextDueAt: null,
      latestErrorCategory: null,
      latestErrorAt: null,
    };
  }

  const [[latestCompleted], [nextDue], [latestError]] = await Promise.all([
    db.select({ sequence: ticks.sequence }).from(ticks)
      .where(and(eq(ticks.matchId, active.id), eq(ticks.state, "completed")))
      .orderBy(desc(ticks.sequence)).limit(1),
    db.select({ scheduledAt: ticks.scheduledAt }).from(ticks)
      .where(and(eq(ticks.matchId, active.id), eq(ticks.state, "scheduled")))
      .orderBy(asc(ticks.scheduledAt)).limit(1),
    db.select({ error: ticks.error, updatedAt: ticks.updatedAt }).from(ticks)
      .where(and(eq(ticks.matchId, active.id), isNotNull(ticks.error)))
      .orderBy(desc(ticks.updatedAt)).limit(1),
  ]);
  const error = isRecord(latestError?.error) ? latestError.error : null;
  return {
    activeMatchId: active.id,
    latestCompletedSequence: latestCompleted?.sequence ?? null,
    nextDueAt: nextDue?.scheduledAt ?? null,
    latestErrorCategory: typeof error?.category === "string" ? error.category : null,
    latestErrorAt: latestError?.updatedAt ?? null,
  };
}

export async function GET(request: Request): Promise<Response> {
  const values = parseEnv(process.env);
  const db = createDb(values.DATABASE_URL);
  return createStatusHandler({
    secret: values.ADMIN_SECRET,
    readStatus: () => readOperationalStatus(db),
  })(request);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
