import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

import { MatchRepository } from "@/db/repositories";
import { accountEvents, decisions, matchFighters, matches, positions, ticks } from "@/db/schema";
import { MatchRunner, type ModelPort } from "@/services/match-runner";
import type { MarketSnapshot } from "@/services/snapshots";
import { makeTestDb, migrateTestDb, seedTestFighterTemplates } from "../support/test-db";

const start = new Date("2026-07-01T00:00:00Z");
const markets = ["BTC", "ETH", ...Array.from({ length: 18 }, (_, i) => `M${i}`)];
const snapshot: MarketSnapshot = {
  capturedAt: start.toISOString(),
  markets: Object.fromEntries(markets.map((market) => [market, {
    mark: "100", fundingRate: "0", dayVolume: "1000", openInterest: "500",
    return30m: "0", return4h: "0", return24h: "0",
  }])),
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("MatchRunner", () => {
  const db = makeTestDb();
  let repo: MatchRepository;

  beforeEach(async () => {
    await migrateTestDb(db);
    repo = new MatchRepository(db);
  });

  async function setup(model: ModelPort, build = vi.fn(async () => snapshot)) {
    const [a, b] = await seedTestFighterTemplates(db);
    const match = await repo.createMatch({ startsAt: start, fighterTemplateIds: [a.id, b.id], markets });
    return { match, build, runner: new MatchRunner(repo, { build }, model) };
  }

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
  });

  it("returns idle when no tick is due", async () => {
    const { runner } = await setup({ decide: vi.fn() });
    await expect(runner.runDueTick(new Date("2026-06-30T23:59:00Z"))).resolves.toEqual({ status: "idle" });
  });

  it("persists the snapshot before models and does not call models when capture fails", async () => {
    const model = { decide: vi.fn() };
    const build = vi.fn(async () => { throw new Error("price unavailable"); });
    const { runner } = await setup(model, build);
    await expect(runner.runDueTick(start)).rejects.toThrow("price unavailable");
    expect(model.decide).not.toHaveBeenCalled();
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

  it("resumes from one stored response and calls only the missing fighter", async () => {
    const model = { decide: vi.fn(async () => ({ status: "valid" as const, raw: "ok", decision: { orders: [], reasoning: "hold", trashtalk: "yo" }, latencyMs: 1 })) };
    const { runner } = await setup(model);
    const claimed = await repo.claimLatestDueTick(start);
    if (!claimed) throw new Error("missing tick");
    await repo.saveSnapshot(claimed.id, snapshot);
    const [fighter] = await db.select().from(matchFighters).where(eq(matchFighters.matchId, claimed.matchId));
    await repo.saveDecision({ tickId: claimed.id, matchFighterId: fighter.id, state: "valid", rawOutput: "stored", parsedPayload: { orders: [], reasoning: "stored", trashtalk: "stored" }, promptPayload: {} });

    await expect(runner.runDueTick(new Date("2026-07-01T00:06:00Z"))).resolves.toMatchObject({ status: "completed" });
    expect(model.decide).toHaveBeenCalledOnce();
  });

  it("skips older overdue ticks and duplicate invocation settles once", async () => {
    const { match, runner } = await setup({ decide: vi.fn(async () => ({ status: "valid" as const, raw: "ok", decision: { orders: [], reasoning: "hold", trashtalk: "yo" }, latencyMs: 1 })) });
    const now = new Date("2026-07-01T01:00:00Z");
    await runner.runDueTick(now);
    await expect(runner.runDueTick(now)).resolves.toEqual({ status: "idle" });
    const rows = await repo.listTicks(match.id);
    expect(rows.slice(0, 2).every((tick) => tick.state === "skipped")).toBe(true);
    expect(rows[2].state).toBe("completed");
    expect(await db.select().from(accountEvents)).toHaveLength(0);
  });

  it("rejects opens and force-closes positions on the final tick", async () => {
    const model: ModelPort = { decide: vi.fn(async (): ReturnType<ModelPort["decide"]> => ({ status: "valid", raw: "ok", decision: { orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 20, leverage: 2 }], reasoning: "buy", trashtalk: "last" }, latencyMs: 1 })) };
    const { match, runner } = await setup(model);
    const [fighter] = await db.select().from(matchFighters).where(eq(matchFighters.matchId, match.id));
    await db.insert(positions).values({ matchFighterId: fighter.id, market: "BTC", side: "long", quantity: "1", entryPrice: "90", initialMargin: "20", leverage: "2", openedAt: start });
    await db.update(ticks).set({ state: "skipped" }).where(eq(ticks.matchId, match.id));
    await db.update(ticks).set({ state: "scheduled" }).where(eq(ticks.sequence, 335));

    await runner.runDueTick(new Date("2026-07-07T23:59:00Z"));
    expect(await db.select().from(positions).where(eq(positions.status, "open"))).toHaveLength(0);
    expect((await db.select().from(accountEvents)).some((event) => event.type === "final_settlement")).toBe(true);
    const [completedMatch] = await db.select().from(matches).where(eq(matches.id, match.id));
    expect(completedMatch.state).toBe("completed");
    expect(completedMatch.finalValues).toBeTruthy();
  });
});
