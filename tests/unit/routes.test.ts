import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createAdminMatchesHandler, createAdminPost } from "@/app/api/admin/matches/route";
import { createCronTickHandler, withQStashVerification } from "@/app/api/cron/tick/route";
import { createStatusGet, createStatusHandler } from "@/app/api/status/route";
import { hasAdminBearer } from "@/lib/auth";
import { TickExecutionError } from "@/services/match-runner";

const ADMIN_SECRET = "a".repeat(32);

describe("protected routes", () => {
  it("validates empty, short, long, wrong, and equal bearer credentials exactly", () => {
    expect(hasAdminBearer(request("https://example.test/api/status"), ADMIN_SECRET)).toBe(false);
    expect(hasAdminBearer(request("https://example.test/api/status", { authorization: "Bearer short" }), ADMIN_SECRET)).toBe(false);
    expect(hasAdminBearer(request("https://example.test/api/status", { authorization: `Basic ${ADMIN_SECRET}` }), ADMIN_SECRET)).toBe(false);
    expect(hasAdminBearer(request("https://example.test/api/status", { authorization: `Bearer ${ADMIN_SECRET}x` }), ADMIN_SECRET)).toBe(false);
    expect(hasAdminBearer(request("https://example.test/api/status", { authorization: `Bearer ${"b".repeat(32)}` }), ADMIN_SECRET)).toBe(false);
    expect(hasAdminBearer(request("https://example.test/api/status", { authorization: `Bearer ${ADMIN_SECRET}` }), ADMIN_SECRET)).toBe(true);
  });

  it("rejects cron requests without a valid QStash signature", async () => {
    const core = vi.fn(async () => Response.json({ status: "idle" }));
    const handler = withQStashVerification(core, {
      currentSigningKey: "current-signing-key",
      nextSigningKey: "next-signing-key",
    });

    const unsigned = await handler(request("https://example.test/api/cron/tick", {}, "POST"));
    const invalid = await handler(request("https://example.test/api/cron/tick", { "upstash-signature": "invalid" }, "POST"));

    expect(unsigned.status).toBe(401);
    expect(invalid.status).toBe(401);
    expect(core).not.toHaveBeenCalled();
  });

  it("accepts a valid QStash signature and returns a minimal tick DTO", async () => {
    const key = "current-signing-key";
    const core = createCronTickHandler({
      runner: { runDueTick: vi.fn().mockResolvedValue({ status: "completed", matchId: "match-1", tickId: "tick-1", sequence: 8 }) },
      now: () => new Date("2026-06-19T12:00:00Z"),
    });
    const handler = withQStashVerification(core, { currentSigningKey: key, nextSigningKey: "next-signing-key" });
    const signature = signQStash("", key);

    const response = await handler(request("https://example.test/api/cron/tick", { "upstash-signature": signature }, "POST"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "completed", matchId: "match-1", tickId: "tick-1", sequence: 8 });
  });

  it("accepts signatures made with the next QStash signing key", async () => {
    const nextKey = "next-signing-key";
    const core = vi.fn(async () => Response.json({ status: "idle" }));
    const handler = withQStashVerification(core, {
      currentSigningKey: "current-signing-key",
      nextSigningKey: nextKey,
    });

    const response = await handler(request("https://example.test/api/cron/tick", {
      "upstash-signature": signQStash("", nextKey),
    }, "POST"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "idle" });
  });

  it.each([
    { result: { status: "idle" as const }, label: "idle" },
    { result: { status: "lost_lease" as const, matchId: "match-1", tickId: "tick-1", sequence: 4 }, label: "lost lease" },
  ])("acknowledges $label runner results", async ({ result }) => {
    const handler = createCronTickHandler({ runner: { runDueTick: vi.fn().mockResolvedValue(result) } });

    const response = await handler(request("https://example.test/api/cron/tick", {}, "POST"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
  });

  it("returns retryable infrastructure failures as non-2xx cron responses", async () => {
    const handler = createCronTickHandler({
      runner: { runDueTick: vi.fn().mockRejectedValue(new TickExecutionError("database", true)) },
      now: () => new Date("2026-06-19T12:00:00Z"),
    });

    const response = await handler(request("https://example.test/api/cron/tick", {}, "POST"));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "retryable_failure", category: "database" });
  });

  it("acknowledges terminal and unknown failures without exposing their messages", async () => {
    const terminal = createCronTickHandler({
      runner: { runDueTick: vi.fn().mockRejectedValue(new TickExecutionError("validation", false)) },
    });
    const unknown = createCronTickHandler({
      runner: { runDueTick: vi.fn().mockRejectedValue(new Error("SECRET SENTINEL")) },
    });

    const terminalResponse = await terminal(request("https://example.test/api/cron/tick", {}, "POST"));
    const unknownResponse = await unknown(request("https://example.test/api/cron/tick", {}, "POST"));

    expect(terminalResponse.status).toBe(200);
    expect(await terminalResponse.json()).toEqual({ status: "failed", category: "validation" });
    expect(unknownResponse.status).toBe(200);
    expect(await unknownResponse.json()).toEqual({ status: "failed", category: "unknown" });
  });

  it("treats a completed tick containing fighter provider failure as success", async () => {
    const handler = createCronTickHandler({
      runner: { runDueTick: vi.fn().mockResolvedValue({ status: "completed", matchId: "match-1", tickId: "tick-1", sequence: 2 }) },
    });

    const response = await handler(request("https://example.test/api/cron/tick", {}, "POST"));

    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe("completed");
  });

  it("rejects unauthenticated admin and status requests", async () => {
    const admin = createAdminMatchesHandler({
      secret: ADMIN_SECRET,
      repository: { createMatch: vi.fn() },
      marketProvider: { getEligibleMarkets: vi.fn() },
    });
    const status = createStatusHandler({ secret: ADMIN_SECRET, readStatus: vi.fn() });

    expect((await admin(request("https://example.test/api/admin/matches", {}, "POST", "{}"))).status).toBe(401);
    expect((await status(request("https://example.test/api/status"))).status).toBe(401);
  });

  it("strictly validates match creation input", async () => {
    const repository = { createMatch: vi.fn() };
    const marketProvider = { getEligibleMarkets: vi.fn() };
    const handler = createAdminMatchesHandler({ secret: ADMIN_SECRET, repository, marketProvider });
    const response = await handler(authorized("https://example.test/api/admin/matches", "POST", JSON.stringify({
      fighterTemplateIds: ["not-a-uuid", "also-not-a-uuid"],
      startsAt: "June 19",
      unexpected: true,
    })));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
    expect(repository.createMatch).not.toHaveBeenCalled();
    expect(marketProvider.getEligibleMarkets).not.toHaveBeenCalled();
  });

  it("rejects duplicate fighter template IDs", async () => {
    const fighterId = "00000000-0000-4000-8000-000000000001";
    const repository = { createMatch: vi.fn() };
    const marketProvider = { getEligibleMarkets: vi.fn() };
    const handler = createAdminMatchesHandler({ secret: ADMIN_SECRET, repository, marketProvider });

    const response = await handler(authorized("https://example.test/api/admin/matches", "POST", JSON.stringify({
      fighterTemplateIds: [fighterId, fighterId],
      startsAt: "2026-07-01T00:00:00Z",
    })));

    expect(response.status).toBe(400);
    expect(repository.createMatch).not.toHaveBeenCalled();
  });

  it("rejects match starts that are not on a UTC half-hour boundary", async () => {
    const repository = { createMatch: vi.fn() };
    const marketProvider = { getEligibleMarkets: vi.fn() };
    const handler = createAdminMatchesHandler({ secret: ADMIN_SECRET, repository, marketProvider });

    const response = await handler(authorized("https://example.test/api/admin/matches", "POST", JSON.stringify({
      fighterTemplateIds: ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"],
      startsAt: "2026-07-01T00:01:00Z",
    })));

    expect(response.status).toBe(400);
    expect(repository.createMatch).not.toHaveBeenCalled();
    expect(marketProvider.getEligibleMarkets).not.toHaveBeenCalled();
  });

  it("derives and freezes the current 20-market roster when creating a match", async () => {
    const match = {
      id: "match-1", state: "scheduled", startsAt: new Date("2026-07-01T00:00:00Z"),
      endsAt: new Date("2026-07-08T00:00:00Z"), promptPayload: "must-not-leak",
    };
    const repository = { createMatch: vi.fn().mockResolvedValue(match) };
    const marketProvider = { getEligibleMarkets: vi.fn().mockResolvedValue(marketContexts()) };
    const handler = createAdminMatchesHandler({ secret: ADMIN_SECRET, repository, marketProvider });
    const response = await handler(authorized("https://example.test/api/admin/matches", "POST", JSON.stringify({
      fighterTemplateIds: ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"],
      startsAt: "2026-07-01T00:00:00Z",
    })));

    expect(repository.createMatch).toHaveBeenCalledWith({
      fighterTemplateIds: ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"],
      startsAt: new Date("2026-07-01T00:00:00Z"),
      markets: ["BTC", "ETH", ...Array.from({ length: 18 }, (_, index) => `M${index}`)]
        .map((market) => ({ market, sizeDecimals: 2 })),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      matchId: "match-1", state: "scheduled", startsAt: "2026-07-01T00:00:00.000Z", endsAt: "2026-07-08T00:00:00.000Z",
    });
  });

  it("surfaces the one-scheduled-or-active-match invariant as conflict", async () => {
    const conflict = Object.assign(new Error("duplicate key"), { code: "23505", constraint_name: "matches_one_active_v1_unique" });
    const handler = createAdminMatchesHandler({
      secret: ADMIN_SECRET,
      repository: { createMatch: vi.fn().mockRejectedValue(conflict) },
      marketProvider: { getEligibleMarkets: vi.fn().mockResolvedValue(marketContexts()) },
    });
    const response = await handler(authorized("https://example.test/api/admin/matches", "POST", JSON.stringify({
      fighterTemplateIds: ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"],
      startsAt: "2026-07-01T00:00:00Z",
    })));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "match_conflict" });
  });

  it("returns only the secret-free operational status DTO", async () => {
    const readStatus = vi.fn().mockResolvedValue({
      activeMatchId: "match-1", latestCompletedSequence: 7, nextDueAt: new Date("2026-06-19T12:30:00Z"),
      latestErrorCategory: "market_data", latestErrorAt: new Date("2026-06-19T12:01:00Z"),
      databaseUrl: "postgres://secret", prompt: "must-not-leak",
    });
    const handler = createStatusHandler({ secret: ADMIN_SECRET, readStatus });
    const response = await handler(authorized("https://example.test/api/status"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      activeMatchId: "match-1", latestCompletedSequence: 7, nextDueAt: "2026-06-19T12:30:00.000Z",
      latestErrorCategory: "market_data", latestErrorAt: "2026-06-19T12:01:00.000Z",
    });
  });

  it("rejects bearer requests before parsing env or constructing database clients", async () => {
    const adminReadEnv = vi.fn();
    const adminGetDb = vi.fn();
    const statusReadEnv = vi.fn();
    const statusGetDb = vi.fn();
    const admin = createAdminPost({
      adminSecret: () => ADMIN_SECRET,
      readEnv: adminReadEnv,
      getDb: adminGetDb,
      marketProvider: vi.fn(),
    });
    const status = createStatusGet({
      adminSecret: () => ADMIN_SECRET,
      readEnv: statusReadEnv,
      getDb: statusGetDb,
    });

    expect((await admin(request("https://example.test/api/admin/matches", {}, "POST", "{}"))).status).toBe(401);
    expect((await status(request("https://example.test/api/status"))).status).toBe(401);
    expect(adminReadEnv).not.toHaveBeenCalled();
    expect(adminGetDb).not.toHaveBeenCalled();
    expect(statusReadEnv).not.toHaveBeenCalled();
    expect(statusGetDb).not.toHaveBeenCalled();
  });

  it("fails closed before env parsing when the configured admin secret is absent", async () => {
    const readEnv = vi.fn();
    const getDb = vi.fn();
    const admin = createAdminPost({
      adminSecret: () => "",
      readEnv,
      getDb,
      marketProvider: vi.fn(),
    });
    const status = createStatusGet({ adminSecret: () => "", readEnv, getDb });

    expect((await admin(request("https://example.test/api/admin/matches", {}, "POST", "{}"))).status).toBe(401);
    expect((await status(request("https://example.test/api/status"))).status).toBe(401);
    expect(readEnv).not.toHaveBeenCalled();
    expect(getDb).not.toHaveBeenCalled();
  });
});

function request(url: string, headers: HeadersInit = {}, method = "GET", body?: string) {
  return new Request(url, { method, headers, ...(body === undefined ? {} : { body }) });
}

function authorized(url: string, method = "GET", body?: string) {
  return request(url, { authorization: `Bearer ${ADMIN_SECRET}`, "content-type": "application/json" }, method, body);
}

function signQStash(body: string, key: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iss: "Upstash", iat: now, exp: now + 60, body: createHash("sha256").update(body).digest("base64url") }));
  const signature = createHmac("sha256", key).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function base64url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

function marketContexts() {
  return ["BTC", "ETH", ...Array.from({ length: 18 }, (_, index) => `M${index}`)].map((market, index) => ({
    market, mark: "100", dayVolume: String(1_000 - index), openInterest: "100", fundingRate: "0", sizeDecimals: 2, delisted: false as const,
  }));
}
