import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import { ArenaReadService } from "@/services/read-models";
import { createCurrentMatchHandler } from "@/app/api/matches/current/route";
import { createMatchHandler } from "@/app/api/matches/[matchId]/route";
import { makeTestDb, migrateTestDb, seedTestFighterTemplates } from "@/../tests/support/test-db";

describe("public arena read models", () => {
  const db = makeTestDb();

  beforeEach(async () => {
    await migrateTestDb(db);
  });

  it("omits leaderId for an exact equity tie", async () => {
    const matchId = await seedArena(db);
    await db.update(schema.matchFighters).set({ equity: "1000" }).where(eq(schema.matchFighters.matchId, matchId));
    expect(await new ArenaReadService(db).getArena(matchId)).not.toHaveProperty("leaderId");
  });

  it("returns newest-first reveals and aggregates authoritative public statistics without private fields", async () => {
    const matchId = await seedArena(db);

    const arena = await new ArenaReadService(db).getArena(matchId);

    expect(arena).not.toBeNull();
    expect(arena!.reveals.map((item) => item.sequence)).toEqual(
      [...arena!.reveals.map((item) => item.sequence)].sort((a, b) => b - a),
    );
    expect(arena!.reveals.find(({ sequence, kind }) => sequence === 3 && kind === "decision")).toMatchObject({
      reasoning: "&lt;script data-x=&quot;1&quot;&gt;Tom &amp; &#39;Jerry&#39;&lt;/script&gt;",
      trashtalk: "public banter",
    });
    expect(new Set(arena!.reveals.map(({ kind }) => kind))).toEqual(new Set([
      "decision", "failure", "order_filled", "order_rejected", "funding", "liquidation", "lead_change",
    ]));
    expect(arena!.reveals.filter(({ kind }) => kind === "order_filled").map(({ summary }) => summary))
      .toEqual(expect.arrayContaining(["Opened BTC long", "Closed BTC long"]));
    expect(arena!.reveals.find(({ kind }) => kind === "liquidation")?.summary).toContain("BTC");
    expect(arena!.match).toMatchObject({ completedTicks: 3, totalTicks: 336 });
    const leader = arena!.fighters.find(({ equity }) => equity === "1100")!;
    expect(arena!.leaderId).toBe(leader.id);
    expect(leader).toMatchObject({
      name: "&lt;b&gt;Fighter A&lt;/b&gt;",
      pnl: "100",
      fees: "3",
      funding: "-4",
      failures: 1,
      rejections: 1,
      liquidations: 1,
      liquidationTotal: "7",
      maxDrawdown: "200",
    });
    expect(arena!.fighters.find(({ id }) => id !== leader.id)).toMatchObject({ funding: "3" });
    expect(arena!.positions[0]).toMatchObject({ fighterId: leader.id, market: "BTC", mark: "120", pnl: "36" });
    expect(arena!.markets[0]).toMatchObject({ market: "BTC", mark: "120", change24h: "0.2", funding: "0.001" });
    const serialized = JSON.stringify(arena);
    for (const forbidden of ["rawOutput", "RAW SECRET", "personalityPrompt", "PRIVATE PROMPT", "providerMetadata", "STACK SECRET"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("serves active-or-latest-completed current matches and exact cache headers", async () => {
    const activeId = "00000000-0000-4000-8000-000000000001";
    const arena = { match: { id: activeId } } as never;
    const service = {
      getCurrentArena: vi.fn().mockResolvedValue(arena),
      getArena: vi.fn().mockImplementation(async (id: string) => id === activeId ? arena : null),
    };
    const current = await createCurrentMatchHandler(service)();
    const missing = await createMatchHandler(service)(new Request("https://example.test"), { params: Promise.resolve({ matchId: "00000000-0000-4000-8000-000000000099" }) });
    const found = await createMatchHandler(service)(new Request("https://example.test"), { params: Promise.resolve({ matchId: activeId }) });

    expect(current.status).toBe(200);
    expect(await current.json()).toEqual(arena);
    expect(current.headers.get("cache-control")).toBe("public, max-age=5, stale-while-revalidate=10");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "match_not_found" });
    expect(missing.headers.get("cache-control")).toBe("public, max-age=5, stale-while-revalidate=10");
    expect(found.status).toBe(200);
    expect(service.getArena).toHaveBeenCalledTimes(2);
    expect(service.getArena).toHaveBeenNthCalledWith(1, "00000000-0000-4000-8000-000000000099");
    expect(service.getArena).toHaveBeenNthCalledWith(2, activeId);
  });

  it("selects the active match before completed matches, otherwise the latest completed match", async () => {
    const activeId = await seedArena(db);
    const completedIds = [];
    for (const day of [1, 2]) {
      const [match] = await db.insert(schema.matches).values({
        state: "completed",
        startsAt: new Date(`2026-05-0${day}T00:00:00Z`),
        endsAt: new Date(`2026-05-0${day + 1}T00:00:00Z`),
      }).returning();
      completedIds.push(match.id);
    }
    const service = new ArenaReadService(db);

    expect((await service.getCurrentArena())?.match.id).toBe(activeId);
    await db.update(schema.matches).set({ state: "failed" }).where(eq(schema.matches.id, activeId));
    expect((await service.getCurrentArena())?.match.id).toBe(completedIds[1]);
  });
});

async function seedArena(db: ReturnType<typeof makeTestDb>) {
  const templates = await seedTestFighterTemplates(db);
  const [match] = await db.insert(schema.matches).values({
    state: "active",
    startsAt: new Date("2026-06-19T00:00:00Z"),
    endsAt: new Date("2026-06-26T00:00:00Z"),
    startingCapital: "1000",
  }).returning();
  const fighters = await db.insert(schema.matchFighters).values(templates.map((template, index) => ({
    matchId: match.id,
    fighterTemplateId: template.id,
    slug: template.slug,
    name: index === 0 ? "<b>Fighter A</b>" : template.name,
    model: template.model,
    personality: "PRIVATE PERSONALITY",
    strategy: "PRIVATE STRATEGY",
    promptVersion: template.promptVersion,
    templateSnapshot: { personalityPrompt: "PRIVATE PROMPT" },
    freeCash: index === 0 ? "900" : "800",
    equity: index === 0 ? "1100" : "900",
  }))).returning();
  await db.insert(schema.matchMarkets).values({ matchId: match.id, market: "BTC", sizeDecimals: 5 });
  const ticks = await db.insert(schema.ticks).values([1, 2, 3].map((sequence) => ({
    matchId: match.id,
    sequence,
    state: "completed" as const,
    scheduledAt: new Date(`2026-06-19T0${sequence}:00:00Z`),
    completedAt: new Date(`2026-06-19T0${sequence}:01:00Z`),
    snapshot: { capturedAt: `2026-06-19T0${sequence}:00:00Z`, markets: { BTC: { mark: sequence === 3 ? "120" : "100", return24h: "0.2", fundingRate: "0.001" } } },
    error: sequence === 2 ? { category: "provider", occurredAt: "2026-06-19T02:00:00Z", stack: "STACK SECRET" } : null,
  }))).returning();
  await db.insert(schema.fighterEquityCheckpoints).values([
    { matchFighterId: fighters[0].id, tickId: ticks[0].id, equity: "1000" },
    { matchFighterId: fighters[1].id, tickId: ticks[0].id, equity: "1000" },
    { matchFighterId: fighters[0].id, tickId: ticks[1].id, equity: "800" },
    { matchFighterId: fighters[1].id, tickId: ticks[1].id, equity: "950" },
    { matchFighterId: fighters[0].id, tickId: ticks[2].id, equity: "1100" },
    { matchFighterId: fighters[1].id, tickId: ticks[2].id, equity: "900" },
  ]);
  const decisions = [];
  for (let index = 0; index < ticks.length; index += 1) {
    const [decision] = await db.insert(schema.decisions).values({
      tickId: ticks[index].id,
      matchFighterId: fighters[0].id,
      state: index === 1 ? "provider_error" : "valid",
      rawOutput: "RAW SECRET",
      parsedPayload: { rawOutput: "RAW SECRET" },
      promptPayload: { personalityPrompt: "PRIVATE PROMPT" },
      publicReasoning: index === 2 ? "<script data-x=\"1\">Tom & 'Jerry'</script>" : "public reasoning",
      trashTalk: "public banter",
      providerMetadata: { credential: "SECRET" },
    }).returning();
    decisions.push(decision);
  }
  const [position, receiverPosition] = await db.insert(schema.positions).values([{
    matchFighterId: fighters[0].id,
    market: "BTC",
    side: "long",
    quantity: "2",
    entryPrice: "100",
    initialMargin: "100",
    leverage: "2",
    accumulatedFunding: "4",
    openedAt: new Date("2026-06-19T01:00:00Z"),
  }, {
    matchFighterId: fighters[1].id,
    market: "ETH",
    side: "short",
    quantity: "1",
    entryPrice: "100",
    initialMargin: "100",
    leverage: "1",
    accumulatedFunding: "-3",
    status: "closed" as const,
    openedAt: new Date("2026-06-19T01:00:00Z"),
    closedAt: new Date("2026-06-19T03:00:00Z"),
  }]).returning();
  await db.insert(schema.accountEvents).values([
    { matchFighterId: fighters[0].id, tickId: ticks[0].id, positionId: position.id, type: "position_opened", amount: "-101", balanceAfter: "899", idempotencyKey: "open", metadata: { openingFee: "1" } },
    { matchFighterId: fighters[0].id, tickId: ticks[1].id, positionId: position.id, type: "funding", amount: "4", balanceAfter: "899", idempotencyKey: "funding", fundingHour: new Date("2026-06-19T02:00:00Z"), metadata: { fundingPayment: "4" } },
    { matchFighterId: fighters[1].id, tickId: ticks[1].id, positionId: receiverPosition.id, type: "funding", amount: "-3", balanceAfter: "900", idempotencyKey: "receiver-funding", fundingHour: new Date("2026-06-19T02:00:00Z"), metadata: { fundingPayment: "-3" } },
    { matchFighterId: fighters[0].id, tickId: ticks[2].id, positionId: position.id, type: "liquidation", amount: "7", balanceAfter: "906", idempotencyKey: "liquidation", metadata: { closingFee: "2", liquidationPenalty: "7" } },
  ]);
  await db.insert(schema.orders).values([
    { decisionId: decisions[0].id, matchFighterId: fighters[0].id, orderIndex: 0, market: "BTC", action: "open", side: "long", status: "filled", positionId: position.id },
    { decisionId: decisions[2].id, matchFighterId: fighters[0].id, orderIndex: 0, market: "BTC", action: "close", side: "long", status: "filled", positionId: position.id },
    { decisionId: decisions[2].id, matchFighterId: fighters[0].id, orderIndex: 1, market: "ETH", action: "close", status: "rejected", rejectionReason: "MARKET_NOT_ELIGIBLE" },
  ]);
  return match.id;
}
