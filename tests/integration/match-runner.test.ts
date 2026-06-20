import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { MatchRepository } from "@/db/repositories";
import { accountEvents, decisions, fighterEquityCheckpoints, fundingHourProcessings, matchFighters, matches, orders, positions, ticks } from "@/db/schema";
import { readOperationalStatus } from "@/app/api/status/route";
import { HyperliquidError } from "@/services/hyperliquid";
import { classifyTickFailure, MatchRunner, TickExecutionError, type ModelPort } from "@/services/match-runner";
import type { MarketSnapshot } from "@/services/snapshots";
import { MarketSnapshotError } from "@/services/snapshots";
import type { Logger } from "@/lib/logger";
import { ArenaReadService } from "@/services/read-models";
import { makeTestDb, migrateTestDb, seedTestFighterTemplates } from "../support/test-db";

const start = new Date("2026-07-01T00:00:00Z");
const markets = ["BTC", "ETH", ...Array.from({ length: 18 }, (_, i) => `M${i}`)]
  .map((market) => ({ market, sizeDecimals: 2 }));
const snapshot: MarketSnapshot = {
  capturedAt: start.toISOString(),
  markets: Object.fromEntries(markets.map(({ market, sizeDecimals }) => [market, {
    mark: "100", fundingRate: "0", dayVolume: "1000", openInterest: "500", sizeDecimals,
    return30m: "0", return4h: "0", return24h: "0",
  }])),
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitUntil(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not reached");
}

describe("MatchRunner", () => {
  const db = makeTestDb();
  let repo: MatchRepository;

  beforeEach(async () => {
    await migrateTestDb(db);
    repo = new MatchRepository(db);
  });

  async function setup(
    model: ModelPort,
    build: (matchId: string, at: Date) => Promise<MarketSnapshot> = vi.fn(async () => snapshot),
  ) {
    const [a, b] = await seedTestFighterTemplates(db);
    const match = await repo.createMatch({ startsAt: start, fighterTemplateIds: [a.id, b.id], markets });
    return { match, build, runner: new MatchRunner(repo, { build }, model) };
  }

  it("classifies database transport, validation, programming, and unknown errors safely", () => {
    const validation = z.object({ value: z.string() }).safeParse({ value: 1 });
    if (validation.success) throw new Error("expected invalid fixture");

    expect(classifyTickFailure(Object.assign(new Error("secret"), { code: "CONNECTION_CLOSED" })))
      .toMatchObject({ category: "database", retryable: true, message: "Tick execution failed" });
    expect(classifyTickFailure(validation.error))
      .toMatchObject({ category: "validation", retryable: false, message: "Tick execution failed" });
    expect(classifyTickFailure(new MarketSnapshotError("bad boundary", { retryable: false })))
      .toMatchObject({ category: "validation", retryable: false, message: "Tick execution failed" });
    expect(classifyTickFailure(new TypeError("secret")))
      .toMatchObject({ category: "programming", retryable: false, message: "Tick execution failed" });
    expect(classifyTickFailure(new Error("secret")))
      .toMatchObject({ category: "unknown", retryable: false, message: "Tick execution failed" });
  });

  it("wraps transient database failures that occur before a tick is claimed", async () => {
    const databaseFailure = Object.assign(new Error("SECRET database host"), { code: "CONNECTION_CLOSED" });
    const runner = new MatchRunner(
      { claimLatestDueTick: vi.fn().mockRejectedValue(databaseFailure) } as never,
      { build: vi.fn() },
      { decide: vi.fn() },
    );

    await expect(runner.runDueTick(start)).rejects.toMatchObject({
      category: "database",
      retryable: true,
      message: "Tick execution failed",
    });
  });

  it("uses one scheduled-boundary snapshot, calls fighters concurrently, and completes one reveal", async () => {
    const gate = deferred<void>();
    const bothStarted = deferred<void>();
    const calls: Parameters<ModelPort["decide"]>[0][] = [];
    const model: ModelPort = { decide: vi.fn(async (input): ReturnType<ModelPort["decide"]> => {
      calls.push(input);
      if (calls.length === 2) bothStarted.resolve();
      await gate.promise;
      return { status: "valid", raw: JSON.stringify({ orders: [], reasoning: "hold", trashtalk: "wait" }), decision: { orders: [], reasoning: "hold", trashtalk: "wait" }, latencyMs: 1 };
    }) };
    const { runner, build } = await setup(model);

    const run = runner.runDueTick(new Date("2026-07-01T00:07:00Z"));
    await bothStarted.promise;
    gate.resolve();
    const result = await run;

    expect(build).toHaveBeenCalledOnce();
    expect(build).toHaveBeenCalledWith(expect.any(String), start);
    expect(calls[0].snapshot).toEqual(calls[1].snapshot);
    expect(calls[0].opponentPreviousPublicState).not.toHaveProperty("lastRevealedAction");
    expect(result.status).toBe("completed");
    const current = await new ArenaReadService(db).getCurrentArena();
    expect(current?.match).toMatchObject({ id: result.status === "completed" ? result.matchId : "", status: "active" });
  });

  it("writes one authoritative equity checkpoint per fighter and completed tick", async () => {
    let mark = "100";
    const build = vi.fn(async (): Promise<MarketSnapshot> => ({
      ...snapshot,
      markets: { ...snapshot.markets, BTC: { ...snapshot.markets.BTC, mark } },
    }));
    const { match, runner } = await setup({ decide: vi.fn(async () => ({
      status: "valid" as const,
      raw: "hold",
      decision: { orders: [], reasoning: "hold", trashtalk: "hold" },
      latencyMs: 1,
    })) }, build);
    const fighters = await db.select().from(matchFighters).where(eq(matchFighters.matchId, match.id));
    await db.update(matchFighters).set({ freeCash: "900", equity: "1000" }).where(eq(matchFighters.id, fighters[0].id));
    await db.insert(positions).values({
      matchFighterId: fighters[0].id,
      market: "BTC",
      side: "long",
      quantity: "1",
      entryPrice: "100",
      initialMargin: "100",
      leverage: "1",
      accumulatedFunding: "0",
      openedAt: start,
    });

    await runner.runDueTick(start);
    mark = "80";
    await runner.runDueTick(new Date("2026-07-01T00:30:00Z"));
    mark = "110";
    await runner.runDueTick(new Date("2026-07-01T01:00:00Z"));

    const rows = await db.select().from(fighterEquityCheckpoints);
    expect(rows).toHaveLength(6);
    const completedTicks = await db.select().from(ticks).where(eq(ticks.matchId, match.id));
    const sequenceByTick = new Map(completedTicks.map((tick) => [tick.id, tick.sequence]));
    const fighterRows = rows.filter(({ matchFighterId }) => matchFighterId === fighters[0].id)
      .sort((left, right) => sequenceByTick.get(left.tickId)! - sequenceByTick.get(right.tickId)!);
    expect(fighterRows.map(({ equity }) => equity)).toEqual([
      "1000.000000000000", "980.000000000000", "1010.000000000000",
    ]);
  });

  it("returns idle when no tick is due", async () => {
    const { runner } = await setup({ decide: vi.fn() });
    await expect(runner.runDueTick(new Date("2026-06-30T23:59:00Z"))).resolves.toEqual({ status: "idle" });
  });

  it("persists retryable market failures under the claim fence without destroying resumability", async () => {
    const model = { decide: vi.fn() };
    const build = vi.fn(async () => { throw new HyperliquidError("SECRET price unavailable"); });
    const { match, runner } = await setup(model, build);
    const failure = await runner.runDueTick(start).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TickExecutionError);
    expect(failure).toMatchObject({ category: "market_data", retryable: true });
    expect(model.decide).not.toHaveBeenCalled();
    const [failedTick] = await db.select().from(ticks).where(and(eq(ticks.matchId, match.id), eq(ticks.sequence, 0)));
    expect(failedTick.state).toBe("claimed");
    expect(failedTick.error).toEqual({ category: "market_data", occurredAt: expect.any(String) });

    const status = await readOperationalStatus(db as never);
    expect(status).toEqual({
      activeMatchId: match.id,
      latestCompletedSequence: null,
      nextDueAt: new Date("2026-07-01T00:30:00Z"),
      latestErrorCategory: "market_data",
      latestErrorAt: new Date((failedTick.error as { occurredAt: string }).occurredAt),
    });
  });

  it("classifies unknown programming failures as terminal and marks the tick failed", async () => {
    const model = { decide: vi.fn() };
    const build = vi.fn(async () => { throw new Error("SECRET invariant detail"); });
    const { match, runner } = await setup(model, build);

    const failure = await runner.runDueTick(start).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TickExecutionError);
    expect(failure).toMatchObject({ category: "unknown", retryable: false });
    const [failedTick] = await db.select().from(ticks).where(and(eq(ticks.matchId, match.id), eq(ticks.sequence, 0)));
    expect(failedTick.state).toBe("failed");
    expect(failedTick.error).toEqual({ category: "unknown", occurredAt: expect.any(String) });
    if (!failedTick.claimToken) throw new Error("missing claim token");
    await expect(repo.recordTickFailure(failedTick.id, failedTick.claimToken, {
      category: "market_data", occurredAt: new Date().toISOString(),
    }, true)).resolves.toEqual({ status: "lost_lease" });
  });

  it("persists previous public context before current funding/liquidations and uses it in both prompts", async () => {
    const calls: Parameters<ModelPort["decide"]>[0][] = [];
    const fundedSnapshot: MarketSnapshot = { ...snapshot, markets: Object.fromEntries(Object.entries(snapshot.markets).map(([market, value]) => [market, { ...value, fundingRate: "0.01" }])) };
    const { match, runner } = await setup({ decide: vi.fn(async (input) => {
      calls.push(input);
      return { status: "valid" as const, raw: "hold", decision: { orders: [], reasoning: "hold", trashtalk: "hold" }, latencyMs: 1 };
    }) }, vi.fn(async () => fundedSnapshot));
    const fighters = await db.select().from(matchFighters).where(eq(matchFighters.matchId, match.id));
    await db.insert(positions).values(fighters.map((fighter) => ({
      matchFighterId: fighter.id, market: fighter.id === fighters[0].id ? "BTC" : "ETH",
      side: "long", quantity: "1", entryPrice: "200", initialMargin: "20", leverage: "5", openedAt: start,
    })));

    await runner.runDueTick(start);

    expect(await db.select().from(positions).where(eq(positions.status, "open"))).toHaveLength(0);
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.opponentPreviousPublicState.positions?.length === 1)).toBe(true);
    expect(calls.every((call) => call.opponentPreviousPublicState.equity === "1000.000000000000")).toBe(true);
    for (const call of calls) {
      const own = call.messages[1].content.split("OWN_STATE_JSON\n")[1].split("\nOPPONENT_PREVIOUS_PUBLIC_STATE_JSON")[0];
      expect(JSON.parse(own)).toMatchObject({
        equity: expect.any(String), fees: expect.any(String), funding: expect.any(String),
        positions: [], recentPublicActions: expect.any(Array), latestRejection: null, latestModelError: null,
      });
    }
    const financialEvents = await db.select().from(accountEvents);
    expect(financialEvents.filter(({ type }) => type === "funding")).toHaveLength(2);
    expect(financialEvents.filter(({ type }) => type === "liquidation")).toHaveLength(2);
    expect((await db.select().from(positions)).every(({ realizedPnl }) => realizedPnl !== "0.000000000000")).toBe(true);
    const [tick] = await db.select().from(ticks).where(and(eq(ticks.matchId, match.id), eq(ticks.sequence, 0)));
    expect(tick.decisionContext).toBeTruthy();
  });

  it("keeps a post-risk terminal failure resumable without duplicating economics or advancing the match", async () => {
    const fundedSnapshot: MarketSnapshot = {
      ...snapshot,
      markets: { ...snapshot.markets, BTC: { ...snapshot.markets.BTC, mark: "1", fundingRate: "0.01" } },
    };
    const model: ModelPort = { decide: vi.fn(async () => ({
      status: "valid" as const,
      raw: "hold",
      decision: { orders: [], reasoning: "hold", trashtalk: "hold" },
      latencyMs: 1,
    })) };
    const { match, runner } = await setup(model, vi.fn(async () => fundedSnapshot));
    const [fighter] = await db.select().from(matchFighters).where(eq(matchFighters.matchId, match.id));
    await db.update(matchFighters).set({ freeCash: "980", equity: "1000" }).where(eq(matchFighters.id, fighter.id));
    await db.insert(positions).values({
      matchFighterId: fighter.id, market: "BTC", side: "long", quantity: "1", entryPrice: "100",
      initialMargin: "20", leverage: "5", openedAt: start,
    });
    const originalSettle = repo.settleAndComplete.bind(repo);
    const settle = vi.spyOn(repo, "settleAndComplete")
      .mockRejectedValueOnce(new TypeError("SECRET post-risk invariant"))
      .mockImplementation(originalSettle);

    const failure = await runner.runDueTick(start).catch((error: unknown) => error);

    expect(failure).toMatchObject({ category: "programming", retryable: true, message: "Tick execution failed" });
    const [unfinished] = await db.select().from(ticks).where(and(eq(ticks.matchId, match.id), eq(ticks.sequence, 0)));
    expect(unfinished).toMatchObject({ state: "decisions_ready", error: { category: "programming", occurredAt: expect.any(String) } });
    expect((unfinished.decisionContext as { publicStates: Record<string, { positions: unknown[] }> }).publicStates[fighter.id].positions).toHaveLength(1);
    expect(await db.select().from(accountEvents).where(eq(accountEvents.type, "funding"))).toHaveLength(1);
    expect(await db.select().from(accountEvents).where(eq(accountEvents.type, "liquidation"))).toHaveLength(1);
    expect(await db.select().from(orders)).toHaveLength(0);
    const oldestClaim = await repo.claimLatestDueTick(new Date("2026-07-01T00:30:00Z"));
    expect(oldestClaim).toMatchObject({ id: unfinished.id, sequence: 0 });

    await expect(runner.runDueTick(new Date("2026-07-01T00:36:00Z"))).resolves.toMatchObject({
      status: "completed", tickId: unfinished.id, sequence: 0,
    });
    expect(settle).toHaveBeenCalledTimes(2);
    expect(model.decide).toHaveBeenCalledTimes(2);
    expect(await db.select().from(accountEvents).where(eq(accountEvents.type, "funding"))).toHaveLength(1);
    expect(await db.select().from(accountEvents).where(eq(accountEvents.type, "liquidation"))).toHaveLength(1);
    expect(await db.select().from(orders)).toHaveLength(0);
    const [recovered] = await db.select().from(ticks).where(eq(ticks.id, unfinished.id));
    expect(recovered.state).toBe("completed");
    expect(recovered.decisionContext).toEqual(unfinished.decisionContext);
  });

  it("audits each requested order faithfully and links fills to their economic events", async () => {
    let call = 0;
    const model: ModelPort = { decide: vi.fn(async () => {
      call += 1;
      const decisionsByCall = [
        { orders: [
          { action: "open" as const, market: "BTC", side: "long" as const, margin_usd: 20, leverage: 3 },
          { action: "close" as const, market: "ETH" },
        ], reasoning: "open and close", trashtalk: "go" },
        { orders: [
          { action: "open" as const, market: "ETH", side: "short" as const, margin_usd: 900, leverage: 5 },
          { action: "close" as const, market: "M0" },
        ], reasoning: "try", trashtalk: "go" },
        { orders: [{ action: "close" as const, market: "BTC" }], reasoning: "close", trashtalk: "done" },
        { orders: [], reasoning: "hold", trashtalk: "hold" },
      ];
      return { status: "valid" as const, raw: `decision-${call}`, decision: decisionsByCall[call - 1], latencyMs: 1 };
    }) };
    const { runner } = await setup(model);

    await runner.runDueTick(start);
    await runner.runDueTick(new Date("2026-07-01T00:30:00Z"));

    const rows = await db.select().from(orders);
    expect(rows).toHaveLength(5);
    expect(rows.map(({ action, market, orderIndex, status }) => ({ action, market, orderIndex, status }))).toEqual(expect.arrayContaining([
      { action: "open", market: "BTC", orderIndex: 0, status: "filled" },
      { action: "close", market: "ETH", orderIndex: 1, status: "rejected" },
      { action: "open", market: "ETH", orderIndex: 0, status: "rejected" },
      { action: "close", market: "M0", orderIndex: 1, status: "rejected" },
      { action: "close", market: "BTC", orderIndex: 0, status: "filled" },
    ]));
    expect(rows.find((row) => row.action === "open" && row.market === "BTC")).toMatchObject({
      side: "long", requestedMargin: "20.000000000000", requestedLeverage: "3.000000000000",
      quantity: "0.600000000000", positionId: expect.any(String), accountEventId: expect.any(String), rejectionReason: null,
    });
    expect(rows.find((row) => row.action === "close" && row.market === "BTC")).toMatchObject({
      side: null, requestedMargin: null, requestedLeverage: null,
      positionId: expect.any(String), accountEventId: expect.any(String), rejectionReason: null,
    });
    expect(rows.find((row) => row.action === "open" && row.market === "ETH")).toMatchObject({
      side: "short", requestedMargin: "900.000000000000", requestedLeverage: "5.000000000000",
      positionId: null, accountEventId: null, rejectionReason: "SINGLE_POSITION_MARGIN_LIMIT",
    });
    expect(rows.find((row) => row.action === "close" && row.market === "ETH")).toMatchObject({
      side: null, requestedMargin: null, requestedLeverage: null,
      positionId: null, accountEventId: null, rejectionReason: "POSITION_NOT_FOUND",
    });
    expect(rows.find((row) => row.action === "close" && row.market === "M0")).toMatchObject({
      positionId: null, accountEventId: null, rejectionReason: "POSITION_NOT_FOUND",
    });
    expect(new Set(rows.map(({ decisionId, orderIndex }) => `${decisionId}:${orderIndex}`)).size).toBe(5);
  });

  it("applies missed hourly funding on the first successful half-hour tick", async () => {
    const fundedSnapshot: MarketSnapshot = {
      ...snapshot,
      capturedAt: "2026-07-01T00:30:00.000Z",
      markets: { ...snapshot.markets, BTC: { ...snapshot.markets.BTC, fundingRate: "0.01" } },
    };
    const { match, runner } = await setup({ decide: vi.fn(async () => ({
      status: "valid" as const, raw: "hold", decision: { orders: [], reasoning: "hold", trashtalk: "hold" }, latencyMs: 1,
    })) }, vi.fn(async () => fundedSnapshot));
    const [fighter] = await db.select().from(matchFighters).where(eq(matchFighters.matchId, match.id));
    await db.update(matchFighters).set({ freeCash: "900" }).where(eq(matchFighters.id, fighter.id));
    await db.insert(positions).values({
      matchFighterId: fighter.id, market: "BTC", side: "long", quantity: "1", entryPrice: "100",
      initialMargin: "100", leverage: "1", openedAt: start,
    });
    await runner.runDueTick(new Date("2026-07-01T00:30:00Z"));
    const funding = await db.select().from(accountEvents).where(eq(accountEvents.type, "funding"));
    expect(funding).toHaveLength(1);
    expect(funding[0].fundingHour).toEqual(start);
    expect(await db.select().from(fundingHourProcessings)).toHaveLength(2);
  });

  it("does not retroactively fund a position opened after the hour was processed", async () => {
    let call = 0;
    const model: ModelPort = { decide: vi.fn(async () => {
      call += 1;
      const open = call === 1;
      return {
        status: "valid" as const, raw: open ? "open" : "hold", latencyMs: 1,
        decision: {
          orders: open ? [{ action: "open" as const, market: "BTC", side: "long" as const, margin_usd: 20, leverage: 1 }] : [],
          reasoning: open ? "open" : "hold", trashtalk: "hold",
        },
      };
    }) };
    const build = vi.fn(async (_matchId: string, at: Date): Promise<MarketSnapshot> => ({
      ...snapshot, capturedAt: at.toISOString(),
      markets: { ...snapshot.markets, BTC: { ...snapshot.markets.BTC, fundingRate: "0.01" } },
    }));
    const { runner } = await setup(model, build);
    await runner.runDueTick(start);
    await runner.runDueTick(new Date("2026-07-01T00:30:00Z"));
    expect(await db.select().from(positions).where(eq(positions.status, "open"))).toHaveLength(1);
    expect(await db.select().from(accountEvents).where(eq(accountEvents.type, "funding"))).toHaveLength(0);
    const markers = await db.select().from(fundingHourProcessings);
    expect(markers).toHaveLength(2);
    expect(markers.every(({ fundingHour }) => fundingHour.getTime() === start.getTime())).toBe(true);
  });

  it("does not duplicate funding when hour processing is retried", async () => {
    const { match } = await setup({ decide: vi.fn() });
    const [fighter] = await db.select().from(matchFighters).where(eq(matchFighters.matchId, match.id));
    await db.update(matchFighters).set({ freeCash: "900" }).where(eq(matchFighters.id, fighter.id));
    await db.insert(positions).values({
      matchFighterId: fighter.id, market: "BTC", side: "long", quantity: "1", entryPrice: "100",
      initialMargin: "100", leverage: "1", openedAt: start,
    });
    const claimed = await repo.claimLatestDueTick(start);
    if (!claimed?.claimToken) throw new Error("expected claim");
    const funded = { ...snapshot, markets: { ...snapshot.markets, BTC: { ...snapshot.markets.BTC, fundingRate: "0.01" } } };
    await repo.applyFundingAndLiquidations(claimed.id, claimed.claimToken, funded);
    await repo.applyFundingAndLiquidations(claimed.id, claimed.claimToken, funded);
    expect(await db.select().from(accountEvents).where(eq(accountEvents.type, "funding"))).toHaveLength(1);
    expect(await db.select().from(fundingHourProcessings)).toHaveLength(2);
  });

  it("turns one provider error into a visible hold while the other fighter fills", async () => {
    let call = 0;
    const { runner } = await setup({ decide: vi.fn(async () => ++call === 1
      ? { status: "provider_error" as const, error: "upstream", latencyMs: 2 }
      : { status: "valid" as const, raw: "ok", decision: { orders: [{ action: "open" as const, market: "BTC", side: "long" as const, margin_usd: 20, leverage: 2 }], reasoning: "buy", trashtalk: "go" }, latencyMs: 2 }) });
    await expect(runner.runDueTick(start)).resolves.toMatchObject({ status: "completed" });
    expect((await db.select().from(decisions)).map((row) => row.state).sort()).toEqual(["provider_error", "valid"]);
    expect(await db.select().from(positions)).toHaveLength(1);
  });

  it("recovers a real interrupted reveal, calls only the missing fighter, and fences the stale worker", async () => {
    const staleGate = deferred<void>();
    let calls = 0;
    const model: ModelPort = { decide: vi.fn(async () => {
      calls += 1;
      const callNumber = calls;
      if (callNumber === 2) await staleGate.promise;
      const raw = callNumber === 1 ? "first-raw" : callNumber === 2 ? "stale-raw" : "recovery-raw";
      return { status: "valid" as const, raw, decision: { orders: [], reasoning: raw, trashtalk: "yo" }, latencyMs: 1 };
    }) };
    const { runner } = await setup(model);
    const interrupted = runner.runDueTick(start);
    await waitUntil(async () => (await db.select().from(decisions)).length === 1);
    const [first] = await db.select().from(decisions);

    const recovered = await runner.runDueTick(new Date("2026-07-01T00:06:00Z"));
    expect(recovered.status).toBe("completed");
    expect(model.decide).toHaveBeenCalledTimes(3);
    expect((await db.select().from(decisions).where(eq(decisions.id, first.id)))[0].rawOutput).toBe("first-raw");

    staleGate.resolve();
    await expect(interrupted).resolves.toMatchObject({ status: "lost_lease" });
    expect((await db.select().from(decisions).where(eq(decisions.id, first.id)))[0].rawOutput).toBe("first-raw");
    expect((await db.select().from(decisions)).map(({ rawOutput }) => rawOutput).sort()).toEqual(["first-raw", "recovery-raw"]);
  });

  it("fences concurrent duplicate runners and settles one non-hold reveal exactly once", async () => {
    const gate = deferred<void>();
    const bothStarted = deferred<void>();
    let calls = 0;
    const { match, runner } = await setup({ decide: vi.fn(async () => {
      calls += 1;
      if (calls === 2) bothStarted.resolve();
      await gate.promise;
      return { status: "valid" as const, raw: `trade-${calls}`, decision: { orders: [{ action: "open" as const, market: "BTC", side: "long" as const, margin_usd: 20, leverage: 2 }], reasoning: "trade", trashtalk: "go" }, latencyMs: 1 };
    }) });
    const now = new Date("2026-07-01T01:00:00Z");
    const first = runner.runDueTick(now);
    await bothStarted.promise;
    const second = runner.runDueTick(now);
    await expect(second).resolves.toEqual({ status: "idle" });
    gate.resolve();
    await expect(first).resolves.toMatchObject({ status: "completed" });
    const rows = await repo.listTicks(match.id);
    expect(rows.slice(0, 2).every((tick) => tick.state === "skipped")).toBe(true);
    expect(rows[2].state).toBe("completed");
    expect(await db.select().from(positions)).toHaveLength(2);
    expect(await db.select().from(orders)).toHaveLength(2);
    const events = await db.select().from(accountEvents);
    expect(events).toHaveLength(2);
    expect(new Set(events.map((event) => event.idempotencyKey)).size).toBe(2);
  });

  it("serializes a stale unfinished sequence before a newer due sequence for the same match", async () => {
    const gate = deferred<void>();
    const oldBothStarted = deferred<void>();
    let calls = 0;
    const { match, runner } = await setup({ decide: vi.fn(async () => {
      calls += 1;
      if (calls === 2) oldBothStarted.resolve();
      await gate.promise;
      return { status: "valid" as const, raw: `sequence-call-${calls}`, decision: { orders: [{ action: "open" as const, market: "BTC", side: "long" as const, margin_usd: 20, leverage: 2 }], reasoning: "trade", trashtalk: "go" }, latencyMs: 1 };
    }) });
    const matchTicks = await repo.listTicks(match.id);
    const [oldTick, newerTick] = matchTicks;
    const initialClaim = await repo.claimLatestDueTick(start);
    expect(initialClaim?.sequence).toBe(0);
    await db.update(ticks).set({ claimedAt: new Date("2026-06-30T23:50:00Z") }).where(eq(ticks.id, oldTick.id));

    const first = runner.runDueTick(new Date("2026-07-01T00:30:00Z"));
    await oldBothStarted.promise;
    const second = runner.runDueTick(new Date("2026-07-01T00:30:00Z"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    gate.resolve();

    await expect(first).resolves.toMatchObject({ status: "completed", sequence: 0 });
    await expect(second).resolves.toEqual({ status: "idle" });
    expect(calls).toBe(2);
    const afterOld = await repo.listTicks(match.id);
    expect(afterOld[0].state).toBe("completed");
    expect(afterOld[1].state).toBe("scheduled");
    expect((await db.select().from(decisions)).every(({ tickId }) => tickId === oldTick.id)).toBe(true);
    expect((await db.select().from(accountEvents)).every(({ tickId }) => tickId === oldTick.id)).toBe(true);

    await expect(runner.runDueTick(new Date("2026-07-01T00:30:00Z"))).resolves.toMatchObject({ status: "completed", sequence: 1 });
    expect((await db.select().from(ticks).where(eq(ticks.id, newerTick.id)))[0].state).toBe("completed");
  });

  it("uses fenced immutable snapshot and decision writes", async () => {
    const { match } = await setup({ decide: vi.fn() });
    const first = await repo.claimLatestDueTick(start);
    if (!first?.claimToken) throw new Error("missing first claim");
    const second = await repo.claimLatestDueTick(new Date("2026-07-01T00:06:00Z"));
    if (!second?.claimToken) throw new Error("missing second claim");
    expect(second.claimGeneration).toBe(first.claimGeneration + 1);
    expect(await repo.saveSnapshot(first.id, first.claimToken, { ...snapshot, capturedAt: "bad" })).toMatchObject({ status: "lost_lease" });
    expect(await repo.saveSnapshot(second.id, second.claimToken, snapshot)).toMatchObject({ status: "applied" });
    expect(await repo.saveSnapshot(second.id, second.claimToken, { ...snapshot, capturedAt: "different" })).toMatchObject({ status: "applied" });
    const [tick] = await db.select().from(ticks).where(and(eq(ticks.matchId, match.id), eq(ticks.sequence, 0)));
    expect((tick.snapshot as MarketSnapshot).capturedAt).toBe(snapshot.capturedAt);
  });

  it("logs fixed safe failures and the accounts-ready stage", async () => {
    const sentinel = "https://secret.invalid/?key=sk-test PROMPT_SENTINEL";
    const entries: unknown[] = [];
    const logger: Logger = { info: (event, fields) => entries.push({ event, ...fields }), error: (event, fields) => entries.push({ event, ...fields }) };
    const model: ModelPort = { decide: vi.fn(async () => ({ status: "valid" as const, raw: "ok", decision: { orders: [], reasoning: "hold", trashtalk: "hold" }, latencyMs: 1 })) };
    const [a, b] = await seedTestFighterTemplates(db);
    await repo.createMatch({ startsAt: start, fighterTemplateIds: [a.id, b.id], markets });
    const failing = new MatchRunner(repo, { build: vi.fn(async () => { throw new HyperliquidError(sentinel); }) }, model, logger);
    await expect(failing.runDueTick(start)).rejects.toMatchObject({ category: "market_data", retryable: true });
    expect(JSON.stringify(entries)).not.toContain(sentinel);

    await db.update(ticks).set({ claimedAt: new Date("2026-06-30T23:50:00Z") });
    const succeeding = new MatchRunner(repo, { build: vi.fn(async () => snapshot) }, model, logger);
    await succeeding.runDueTick(start);
    expect(entries).toContainEqual(expect.objectContaining({ event: "tick.stage", stage: "accounts_ready" }));
  });

  it("rejects opens and force-closes positions on the final tick", async () => {
    const model: ModelPort = { decide: vi.fn(async (): ReturnType<ModelPort["decide"]> => ({ status: "valid", raw: "ok", decision: { orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 20, leverage: 2 }], reasoning: "buy", trashtalk: "last" }, latencyMs: 1 })) };
    const { match, runner } = await setup(model);
    const fighters = await db.select().from(matchFighters).where(eq(matchFighters.matchId, match.id));
    const [fighter] = fighters;
    await db.insert(positions).values({ matchFighterId: fighter.id, market: "BTC", side: "long", quantity: "1", entryPrice: "90", initialMargin: "20", leverage: "2", openedAt: start });
    await db.update(matchFighters).set({ freeCash: "800", equity: "800" }).where(eq(matchFighters.id, fighters[1].id));
    await db.update(ticks).set({ state: "skipped" }).where(eq(ticks.matchId, match.id));
    await db.update(ticks).set({ state: "scheduled" }).where(eq(ticks.sequence, 335));

    await runner.runDueTick(new Date("2026-07-07T23:59:00Z"));
    expect(await db.select().from(positions).where(eq(positions.status, "open"))).toHaveLength(0);
    expect((await db.select().from(accountEvents)).some((event) => event.type === "final_settlement")).toBe(true);
    expect((await db.select().from(orders)).filter((order) => order.status === "rejected")).toEqual([
      expect.objectContaining({ market: "ETH", rejectionReason: "MATCH_ENDING" }),
      expect.objectContaining({ market: "ETH", rejectionReason: "MATCH_ENDING" }),
    ]);
    const [completedMatch] = await db.select().from(matches).where(eq(matches.id, match.id));
    expect(completedMatch.state).toBe("completed");
    expect(completedMatch.finalValues).toBeTruthy();
    expect(completedMatch.winnerMatchFighterId).toBe(fighter.id);
    expect((await new ArenaReadService(db).getCurrentArena())?.match).toMatchObject({ id: match.id, status: "completed" });
  });
});
