# Agent Fight Club v1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and deploy a seven-day paper-perpetual arena where two model/personality fighters trade the same frozen Hyperliquid snapshots every 30 minutes and appear in a replayable public match feed.

**Architecture:** A Next.js App Router application contains the public UI, read routes, protected administration, and a QStash-triggered match runner. Domain code remains framework-independent: Hyperliquid and OpenRouter are adapters, Postgres repositories own durable state, and a deterministic decimal-based settlement engine owns accounting. Neon Postgres is authoritative; retries resume stored snapshots and model responses rather than repeating completed work.

**Tech Stack:** Next.js App Router, TypeScript, Tailwind CSS, Drizzle ORM, Neon Postgres through `postgres`, Decimal.js, Zod, OpenRouter HTTP API, Hyperliquid HTTP API, Upstash QStash, Vitest, Testing Library, PGlite, Playwright, Vercel.

## Global Constraints

- Match duration is exactly seven days with one scheduled tick every 30 minutes and 1,000 paper USDC per fighter.
- v1 runs one active two-fighter match at a time and freezes 20 eligible Hyperliquid perpetual markets for the match.
- Both model calls consume the same stored snapshot, run concurrently, and cannot see the opponent's current decision.
- Orders support only full `open` and full `close`; zero to two orders per fighter/tick; no partial resizing or same-tick reversal.
- Positions use isolated margin, integer leverage from 1× through 5×, at most four open positions, 35% per-position margin, and 80% total committed margin.
- Opening and closing fees are 0.05% of notional; maintenance margin is 5% of current notional; liquidation penalty is 1% of current notional capped at positive position equity.
- All monetary arithmetic uses Decimal.js and Postgres `numeric`; never JavaScript binary floating-point arithmetic.
- Hyperliquid is read-only. No exchange signing, wallet, testnet order, or real-money execution is allowed.
- Postgres is authoritative. Redis is not part of v1.
- Model text is always escaped, external payloads are runtime-validated, QStash is signature-verified, and secrets remain server-only.

## Planned File Structure

```text
src/
  app/
    api/admin/matches/route.ts        protected match creation
    api/cron/tick/route.ts            QStash entrypoint
    api/matches/current/route.ts      current public read model
    api/matches/[matchId]/route.ts    completed/current match read model
    api/status/route.ts               protected operational status
    matches/[matchId]/page.tsx        permanent match page
    matches/[matchId]/opengraph-image.tsx
    page.tsx                          current arena
    globals.css
    layout.tsx
  components/
    arena-client.tsx                  polling boundary
    scoreboard.tsx
    positions.tsx
    reveal-feed.tsx
    match-progress.tsx
  db/
    client.ts                         production Drizzle connection
    schema.ts                         Postgres schema and enums
    repositories.ts                   transaction-safe persistence API
    seed.ts                           initial fighter templates
  domain/
    decimal.ts                        Decimal helpers and rounding
    types.ts                          domain contracts
    decision.ts                       fighter-output schema
    accounting.ts                     open/close/funding/liquidation math
    settlement.ts                     deterministic order settlement
  services/
    hyperliquid.ts                    market adapter
    openrouter.ts                     model adapter
    prompts.ts                        prompt construction
    snapshots.ts                      roster and market snapshot creation
    match-runner.ts                   resumable tick orchestration
    read-models.ts                    public DTO assembly
  lib/
    env.ts                            validated environment
    logger.ts                         structured logging
drizzle/
  0000_initial.sql
tests/
  support/test-db.ts                  isolated PGlite database helper
  unit/
  integration/
  fixtures/
e2e/
  arena.spec.ts
scripts/
  accelerated-match.ts
drizzle.config.ts
vitest.config.ts
playwright.config.ts
.env.example
```

---

### Task 1: Application Foundation and Test Harness

**Files:**
- Create: `package.json`, `pnpm-lock.yaml`, `next.config.ts`, `tsconfig.json`, `postcss.config.mjs`
- Create: `src/app/layout.tsx`, `src/app/page.tsx`, `src/app/globals.css`
- Create: `src/lib/env.ts`, `.env.example`, `vitest.config.ts`, `tests/setup.ts`
- Modify: `.gitignore`
- Test: `tests/unit/env.test.ts`

**Interfaces:**
- Produces: `env` with validated server configuration and `publicEnv` with `NEXT_PUBLIC_APP_URL`.
- Produces: `pnpm test`, `pnpm test:watch`, `pnpm typecheck`, `pnpm lint`, and `pnpm build` commands used by every later task.

- [ ] **Step 1: Scaffold Next.js without overwriting the existing design documents**

```bash
pnpm dlx create-next-app@latest work/afc-scaffold --ts --eslint --tailwind --app --src-dir --import-alias '@/*' --use-pnpm
rsync -a --exclude='.git' --exclude='.gitignore' --exclude='README.md' work/afc-scaffold/ ./
rm -rf work/afc-scaffold
pnpm add drizzle-orm postgres decimal.js zod @upstash/qstash
pnpm add -D drizzle-kit vitest vite-tsconfig-paths @testing-library/react @testing-library/jest-dom @playwright/test @electric-sql/pglite tsx
pnpm pkg set scripts.test='vitest run' scripts.test:watch='vitest' scripts.typecheck='tsc --noEmit' scripts.db:generate='drizzle-kit generate' scripts.db:migrate='drizzle-kit migrate'
```

Expected: the existing `docs/` directory remains intact and `pnpm typecheck` succeeds.

- [ ] **Step 2: Write the failing environment validation test**

```ts
// tests/unit/env.test.ts
import { describe, expect, it } from "vitest";
import { parseEnv } from "@/lib/env";

describe("parseEnv", () => {
  it("rejects an incomplete production environment", () => {
    expect(() => parseEnv({ NODE_ENV: "production" })).toThrow(/DATABASE_URL/);
  });

  it("accepts all required credentials", () => {
    const parsed = parseEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://user:pass@localhost/db",
      OPENROUTER_API_KEY: "key",
      QSTASH_CURRENT_SIGNING_KEY: "current",
      QSTASH_NEXT_SIGNING_KEY: "next",
      ADMIN_SECRET: "a".repeat(32),
      NEXT_PUBLIC_APP_URL: "https://fight.example",
      FIGHTER_DEGEN_MODEL: "provider/degen-model",
      FIGHTER_BOOMER_MODEL: "provider/boomer-model",
    });
    expect(parsed.NEXT_PUBLIC_APP_URL).toBe("https://fight.example");
  });
});
```

- [ ] **Step 3: Run the test and confirm the missing-module failure**

Run: `pnpm test tests/unit/env.test.ts`

Expected: FAIL because `@/lib/env` does not exist.

- [ ] **Step 4: Implement strict environment parsing**

```ts
// src/lib/env.ts
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1),
  OPENROUTER_API_KEY: z.string().min(1),
  QSTASH_CURRENT_SIGNING_KEY: z.string().min(1),
  QSTASH_NEXT_SIGNING_KEY: z.string().min(1),
  ADMIN_SECRET: z.string().min(32),
  NEXT_PUBLIC_APP_URL: z.string().url(),
  FIGHTER_DEGEN_MODEL: z.string().min(3),
  FIGHTER_BOOMER_MODEL: z.string().min(3),
});

export function parseEnv(source: NodeJS.ProcessEnv | Record<string, string | undefined>) {
  return envSchema.parse(source);
}

export const env = process.env.VITEST ? undefined : parseEnv(process.env);
export const publicEnv = {
  appUrl: process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000",
};
```

```dotenv
# .env.example
DATABASE_URL=
OPENROUTER_API_KEY=
QSTASH_CURRENT_SIGNING_KEY=
QSTASH_NEXT_SIGNING_KEY=
ADMIN_SECRET=
NEXT_PUBLIC_APP_URL=http://localhost:3000
FIGHTER_DEGEN_MODEL=
FIGHTER_BOOMER_MODEL=
```

- [ ] **Step 5: Configure Vitest and verify the foundation**

```ts
// vitest.config.ts
import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: { environment: "node", setupFiles: ["tests/setup.ts"] },
});
```

```ts
// tests/setup.ts
import "@testing-library/jest-dom/vitest";
```

Run: `pnpm test tests/unit/env.test.ts && pnpm typecheck && pnpm lint`

Expected: all commands exit 0.

- [ ] **Step 6: Commit the foundation**

```bash
git add package.json pnpm-lock.yaml next.config.ts tsconfig.json postcss.config.mjs src tests vitest.config.ts .env.example .gitignore
git commit -m "chore: scaffold agent fight club app"
```

---

### Task 2: Database Schema, Migrations, and Match Creation

**Files:**
- Create: `src/db/schema.ts`, `src/db/client.ts`, `src/db/repositories.ts`, `src/db/seed.ts`
- Create: `drizzle.config.ts`, `drizzle/0000_initial.sql`
- Test: `tests/integration/repositories.test.ts`

**Interfaces:**
- Produces: `Db`, `createMatch(input)`, `claimLatestDueTick(now)`, `saveSnapshot(tickId, snapshot)`, `saveDecision(input)`, and `settleTick(input)`.
- Consumes: validated `DATABASE_URL` from Task 1.

- [ ] **Step 1: Define the schema with database-enforced idempotency**

Create `src/db/schema.ts` with Drizzle Postgres tables corresponding to the design: `fighter_templates`, `matches`, `match_fighters`, `match_markets`, `ticks`, `decisions`, `orders`, `positions`, and `account_events`. Use UUID primary keys, `numeric(30, 12)` for money/quantity/rates, `jsonb` for immutable snapshots/prompt payloads, and timestamps with timezone. Add these exact constraints:

```ts
uniqueIndex("ticks_match_sequence_unique").on(ticks.matchId, ticks.sequence);
uniqueIndex("decisions_tick_fighter_unique").on(decisions.tickId, decisions.matchFighterId);
uniqueIndex("positions_one_open_market_unique")
  .on(positions.matchFighterId, positions.market)
  .where(sql`${positions.status} = 'open'`);
uniqueIndex("account_events_idempotency_unique").on(accountEvents.idempotencyKey);
uniqueIndex("funding_position_hour_unique").on(accountEvents.positionId, accountEvents.fundingHour);
```

The tick-state enum is `scheduled | claimed | snapshot_ready | decisions_ready | completed | skipped | failed`; match state is `scheduled | active | completed | failed`; decision state is `valid | malformed | provider_error`; order state is `filled | rejected`; position state is `open | closed | liquidated | final_settlement`.

- [ ] **Step 2: Generate and inspect the migration**

```bash
pnpm db:generate
rg 'ticks_match_sequence_unique|account_events_idempotency_unique|funding_position_hour_unique' drizzle/0000_initial.sql
```

Expected: each constraint appears exactly once.

- [ ] **Step 3: Write repository integration tests against PGlite**

```ts
// tests/integration/repositories.test.ts
import { beforeEach, describe, expect, it } from "vitest";
import { makeTestDb, migrateTestDb } from "../support/test-db";
import { MatchRepository } from "@/db/repositories";

describe("MatchRepository", () => {
  const db = makeTestDb();
  const repo = new MatchRepository(db);
  beforeEach(async () => migrateTestDb(db));

  it("creates 336 scheduled ticks for a seven-day match", async () => {
    const [fighterA, fighterB] = await seedTestFighterTemplates(db);
    const match = await repo.createMatch({
      startsAt: new Date("2026-07-01T00:00:00Z"),
      fighterTemplateIds: [fighterA.id, fighterB.id],
      markets: ["BTC", "ETH", ...Array.from({ length: 18 }, (_, i) => `M${i}`)],
    });
    expect(await repo.countTicks(match.id)).toBe(336);
  });

  it("allows only one worker to claim the latest due tick", async () => {
    const now = new Date("2026-07-01T00:30:00Z");
    const [a, b] = await Promise.all([
      repo.claimLatestDueTick(now),
      repo.claimLatestDueTick(now),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });
});
```

- [ ] **Step 4: Implement the production/test connections and repository**

```ts
// src/db/client.ts
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "./schema";

export function createDb(connectionString: string) {
  const client = postgres(connectionString, { prepare: false, max: 5 });
  return drizzle(client, { schema });
}

export type Db = ReturnType<typeof createDb>;
```

`claimLatestDueTick` must run one SQL transaction that marks all but the latest overdue scheduled tick as `skipped`, then claims the latest with `FOR UPDATE SKIP LOCKED`. `createMatch` must snapshot both fighter templates, insert the 20 frozen markets, and insert exactly 336 half-hour tick rows.

- [ ] **Step 5: Run migration and repository tests**

Run: `pnpm test tests/integration/repositories.test.ts && pnpm typecheck`

Expected: PASS; the concurrency test reports one claimed row.

- [ ] **Step 6: Seed the first two configurable fighter templates**

```ts
// src/db/seed.ts (core data shape)
function requiredSeedEnv(name: "FIGHTER_DEGEN_MODEL" | "FIGHTER_BOOMER_MODEL") {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export const initialFighters = [
  {
    slug: "degen",
    name: "Degen",
    model: requiredSeedEnv("FIGHTER_DEGEN_MODEL"),
    personality: "Cocky, impulsive, funny, and concise.",
    strategy: "Favor momentum, accept volatility, and use larger allowed leverage when evidence supports it.",
    promptVersion: "v1",
  },
  {
    slug: "boomer",
    name: "Boomer",
    model: requiredSeedEnv("FIGHTER_BOOMER_MODEL"),
    personality: "Smug, patient, risk-aware, and concise.",
    strategy: "Favor mean reversion, funding awareness, capital preservation, and lower leverage.",
    promptVersion: "v1",
  },
] as const;

if (initialFighters[0].model === initialFighters[1].model) {
  throw new Error("Fighter model identifiers must differ");
}
```

Run: `pnpm db:migrate && pnpm tsx src/db/seed.ts`

Expected: two fighter templates exist and a second seed run performs idempotent upserts.

- [ ] **Step 7: Commit database foundation**

```bash
git add src/db drizzle drizzle.config.ts tests/integration tests/support
git commit -m "feat: add match persistence and idempotent ticks"
```

---

### Task 3: Decimal Accounting and Settlement Engine

**Files:**
- Create: `src/domain/decimal.ts`, `src/domain/types.ts`, `src/domain/accounting.ts`, `src/domain/settlement.ts`
- Test: `tests/unit/accounting.test.ts`, `tests/unit/settlement.test.ts`, `tests/unit/accounting.property.test.ts`

**Interfaces:**
- Produces: `openPosition`, `valuePosition`, `applyFunding`, `closePosition`, `liquidatePosition`, and `settleDecision` as pure functions.
- Consumes/returns decimal values as canonical strings at boundaries; Decimal instances remain internal.

- [ ] **Step 1: Write failing accounting examples**

```ts
// tests/unit/accounting.test.ts
import { describe, expect, it } from "vitest";
import { openPosition, valuePosition } from "@/domain/accounting";

describe("perpetual accounting", () => {
  it("opens a 5x long and charges 5 bps", () => {
    const result = openPosition({ side: "long", margin: "200", leverage: 5, mark: "100" });
    expect(result).toMatchObject({ quantity: "10", openingFee: "0.5", cashRequired: "200.5" });
  });

  it("marks a short profit without floating point drift", () => {
    const result = valuePosition({
      side: "short", quantity: "0.3", entryPrice: "100", initialMargin: "10",
      cumulativeFunding: "0", mark: "90",
    });
    expect(result.unrealizedPnl).toBe("3");
    expect(result.equity).toBe("13");
  });
});
```

- [ ] **Step 2: Run tests and confirm missing accounting functions**

Run: `pnpm test tests/unit/accounting.test.ts`

Expected: FAIL because `@/domain/accounting` does not exist.

- [ ] **Step 3: Implement canonical Decimal helpers and formulas**

```ts
// src/domain/decimal.ts
import Decimal from "decimal.js";

Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export const D = (value: Decimal.Value) => new Decimal(value);
export const canonical = (value: Decimal.Value) => D(value).toFixed(12).replace(/\.?0+$/, "");
```

```ts
// src/domain/accounting.ts (formula core)
import { D, canonical } from "./decimal";

export function openPosition(input: { side: "long" | "short"; margin: string; leverage: number; mark: string }) {
  const notional = D(input.margin).mul(input.leverage);
  const openingFee = notional.mul("0.0005");
  return {
    quantity: canonical(notional.div(input.mark)),
    openingFee: canonical(openingFee),
    cashRequired: canonical(D(input.margin).add(openingFee)),
  };
}
```

Implement `valuePosition`, `applyFunding`, `closePosition`, and `liquidatePosition` directly from Design §7, including the 5% maintenance threshold and capped 1% liquidation penalty.

- [ ] **Step 4: Add settlement-rule tests**

```ts
// tests/unit/settlement.test.ts
it("rejects leverage above 5 without changing the portfolio", () => {
  const result = settleDecision(basePortfolio, snapshot, {
    orders: [{ action: "open", market: "ETH", side: "long", margin_usd: 100, leverage: 6 }],
    reasoning: "maximum conviction", trashtalk: "watch this",
  });
  expect(result.rejections[0].code).toBe("LEVERAGE_LIMIT");
  expect(result.portfolio).toEqual(basePortfolio);
});

it("fills a valid close before evaluating the next open", () => {
  const result = settleDecision(portfolioWithEth, snapshot, {
    orders: [
      { action: "close", market: "ETH" },
      { action: "open", market: "BTC", side: "short", margin_usd: 100, leverage: 2 },
    ], reasoning: "rotate", trashtalk: "adaptation",
  });
  expect(result.fills.map((fill) => fill.market)).toEqual(["ETH", "BTC"]);
});
```

- [ ] **Step 5: Implement deterministic order settlement**

`settleDecision(portfolio, snapshot, decision)` must process orders in array order and return a new immutable portfolio plus `fills`, `rejections`, and `accountEvents`. Enforce market eligibility, no duplicate open market, no same-tick reversal, cash, 10-USDC minimum margin, 35% single-position margin, 80% committed margin, four-position maximum, and leverage 1–5.

- [ ] **Step 6: Add invariant coverage**

```ts
// tests/unit/accounting.property.test.ts
it.each(["0.01", "1", "999.999999", "1000000"])("never returns negative cash for margin %s", (cash) => {
  const result = attemptOversizedOpen(cash);
  expect(D(result.portfolio.cash).gte(0)).toBe(true);
  expect(result.portfolio.positions.length).toBeLessThanOrEqual(4);
});
```

Also test funding idempotency keys, long/short funding direction, liquidation equality boundary, penalty cap, final forced close, and event-replay equality.

- [ ] **Step 7: Verify and commit accounting**

Run: `pnpm test tests/unit/accounting.test.ts tests/unit/settlement.test.ts tests/unit/accounting.property.test.ts && pnpm typecheck`

Expected: PASS with no snapshots or network access.

```bash
git add src/domain tests/unit
git commit -m "feat: implement paper perpetual settlement"
```

---

### Task 4: Hyperliquid Adapter and Frozen Market Snapshots

**Files:**
- Create: `src/services/hyperliquid.ts`, `src/services/snapshots.ts`
- Create: `tests/fixtures/hyperliquid/meta-and-contexts.json`, `tests/fixtures/hyperliquid/candles.json`
- Test: `tests/unit/hyperliquid.test.ts`, `tests/unit/snapshots.test.ts`

**Interfaces:**
- Produces: `HyperliquidClient.getEligibleMarkets(): Promise<MarketContext[]>`, `getCandles(market, interval, start, end)`, `selectMatchMarkets(contexts): MatchMarket[]`, and `SnapshotService.build(matchId, at): Promise<MarketSnapshot>`.
- Produces normalized numeric strings; no `number` values for prices, rates, volume, or open interest.

- [ ] **Step 1: Capture small sanitized fixtures and write normalization tests**

```ts
// tests/unit/hyperliquid.test.ts
it("normalizes active perp contexts and excludes unusable markets", () => {
  const result = normalizeMetaAndAssetContexts(fixture);
  expect(result[0]).toMatchObject({ market: "BTC", mark: expect.any(String), dayVolume: expect.any(String) });
  expect(result.some((market) => market.delisted || market.mark === null)).toBe(false);
});
```

- [ ] **Step 2: Implement the validated HTTP adapter**

Use `POST https://api.hyperliquid.xyz/info` with Zod schemas for `metaAndAssetCtxs` and `candleSnapshot`. Add a 10-second `AbortSignal.timeout`, label non-2xx responses with operation/status, and never silently coerce absent mark prices.

```ts
export interface HyperliquidPort {
  getEligibleMarkets(): Promise<MarketContext[]>;
  getCandles(market: string, interval: "30m" | "4h" | "1d", start: Date, end: Date): Promise<Candle[]>;
}
```

- [ ] **Step 3: Write and implement roster-selection tests**

```ts
it("freezes BTC, ETH, and the next 18 markets by descending day volume", () => {
  const roster = selectMatchMarkets(contextsWith25Markets);
  expect(roster).toHaveLength(20);
  expect(roster.map((market) => market.market)).toEqual(expect.arrayContaining(["BTC", "ETH"]));
  expect(roster).toEqual(selectMatchMarkets([...contextsWith25Markets].reverse()));
});
```

Tie-break equal volume alphabetically so roster selection is deterministic.

- [ ] **Step 4: Build one immutable tick snapshot**

`SnapshotService.build` fetches current contexts once, loads enough candles to calculate 30-minute, 4-hour, and 24-hour returns for the frozen roster, and returns `{ capturedAt, markets: Record<string, SnapshotMarket> }`. If any roster market lacks a mark price, throw `MarketSnapshotError` before model calls.

- [ ] **Step 5: Verify and commit market data**

Run: `pnpm test tests/unit/hyperliquid.test.ts tests/unit/snapshots.test.ts && pnpm typecheck`

Expected: PASS using fixtures only.

```bash
git add src/services/hyperliquid.ts src/services/snapshots.ts tests/fixtures tests/unit/hyperliquid.test.ts tests/unit/snapshots.test.ts
git commit -m "feat: add hyperliquid market snapshots"
```

---

### Task 5: Fighter Decision Contract, Prompts, and OpenRouter

**Files:**
- Create: `src/domain/decision.ts`, `src/services/prompts.ts`, `src/services/openrouter.ts`
- Test: `tests/unit/decision.test.ts`, `tests/unit/prompts.test.ts`, `tests/unit/openrouter.test.ts`

**Interfaces:**
- Produces: `fighterDecisionSchema`, `buildFighterPrompt(input)`, and `OpenRouterClient.decide(input): Promise<ModelResult>`.
- `ModelResult` is `{ status: "valid"; raw: string; decision: FighterDecision; latencyMs: number; provider?: string } | { status: "malformed" | "provider_error"; raw?: string; error: string; latencyMs: number }`.

- [ ] **Step 1: Write strict schema tests**

```ts
it("accepts zero to two exact orders", () => {
  expect(fighterDecisionSchema.parse({ orders: [], reasoning: "wait", trashtalk: "patience" })).toBeTruthy();
});

it("rejects extra fields and a third order", () => {
  const payload = { orders: [open, open, open], reasoning: "go", trashtalk: "go", hidden: "no" };
  expect(() => fighterDecisionSchema.parse(payload)).toThrow();
});
```

- [ ] **Step 2: Implement discriminated strict Zod schemas**

```ts
const openOrderSchema = z.object({
  action: z.literal("open"), market: z.string().min(1), side: z.enum(["long", "short"]),
  margin_usd: z.number().positive(), leverage: z.number().int().min(1).max(5),
}).strict();
const closeOrderSchema = z.object({ action: z.literal("close"), market: z.string().min(1) }).strict();
export const fighterDecisionSchema = z.object({
  orders: z.array(z.discriminatedUnion("action", [openOrderSchema, closeOrderSchema])).max(2),
  reasoning: z.string().min(1).max(400),
  trashtalk: z.string().min(1).max(180),
}).strict();
```

- [ ] **Step 3: Specify prompt-content tests**

The prompt test must prove both fighters receive the same serialized snapshot, the fighter sees its own full state and the opponent's previous public state, and neither prompt contains the opponent's current decision. Snapshot JSON must be key-sorted before embedding to make prompt capture reproducible.

- [ ] **Step 4: Implement prompt construction**

Return OpenRouter messages with one system message containing persona, strategy, arena rules, and the exact JSON contract, followed by one user message containing normalized snapshot/portfolio/opponent data. Instruct the model that public `reasoning` is a short rationale, not hidden chain-of-thought.

- [ ] **Step 5: Test and implement the OpenRouter adapter**

Mock `fetch` for valid JSON, fenced JSON, 429, timeout, and non-JSON content. Call `POST https://openrouter.ai/api/v1/chat/completions` with the snapshotted model, `temperature: 0.2`, and no paid fallback configuration. Parse the assistant string as raw JSON only; fenced output is malformed rather than repaired.

- [ ] **Step 6: Verify and commit fighter decisions**

Run: `pnpm test tests/unit/decision.test.ts tests/unit/prompts.test.ts tests/unit/openrouter.test.ts && pnpm typecheck`

Expected: PASS; malformed/provider errors return typed holds and never throw into the match runner.

```bash
git add src/domain/decision.ts src/services/prompts.ts src/services/openrouter.ts tests/unit
git commit -m "feat: add fighter decision pipeline"
```

---

### Task 6: Resumable Match Runner

**Files:**
- Create: `src/services/match-runner.ts`, `src/lib/logger.ts`
- Modify: `src/db/repositories.ts`
- Test: `tests/integration/match-runner.test.ts`

**Interfaces:**
- Produces: `MatchRunner.runDueTick(now: Date): Promise<RunResult>`.
- Consumes: `MatchRepository`, `SnapshotService`, two snapshotted fighter configs, `ModelPort`, and pure settlement functions.

- [ ] **Step 1: Write the happy-path simultaneous-reveal test**

```ts
it("uses one snapshot, calls fighters concurrently, and completes one reveal", async () => {
  const gate = deferred<void>();
  const models = fakeModelsThatWaitOn(gate.promise);
  const run = runner.runDueTick(now);
  await models.bothStarted;
  gate.resolve();
  const result = await run;
  expect(snapshotService.build).toHaveBeenCalledTimes(1);
  expect(models.calls[0].snapshotId).toBe(models.calls[1].snapshotId);
  expect(result.status).toBe("completed");
});
```

- [ ] **Step 2: Write interruption and asymmetric-failure tests**

Cover: no due tick; price failure before model calls; one provider error while the other fills; process interruption after one stored raw response; retry calls only the missing fighter; duplicate runner calls settle once; older overdue ticks become skipped; final tick rejects opens and force-closes positions.

- [ ] **Step 3: Implement stage-based orchestration**

```ts
export class MatchRunner {
  async runDueTick(now: Date): Promise<RunResult> {
    const tick = await this.repo.claimLatestDueTick(now);
    if (!tick) return { status: "idle" };
    const snapshot = tick.snapshot ?? await this.snapshots.build(tick.matchId, now);
    await this.repo.saveSnapshot(tick.id, snapshot);
    await this.repo.applyFundingAndLiquidations(tick.id, snapshot);
    const pending = await this.repo.getMissingDecisions(tick.id);
    const results = await Promise.all(pending.map((fighter) => this.decide(tick, fighter, snapshot)));
    await Promise.all(results.map((result) => this.repo.saveDecision(result)));
    return this.repo.settleAndComplete(tick.id);
  }
}
```

Keep all external calls outside the settlement transaction. `settleAndComplete` must lock match-fighter and open-position rows, apply decisions in stable fighter-ID order, write events/projections, and transition the tick once.

- [ ] **Step 4: Add structured stage logging**

```ts
logger.info("tick.stage", { matchId, tickId, sequence, stage: "snapshot_ready", latencyMs });
logger.error("tick.failure", { matchId, tickId, sequence, stage, category, message });
```

Log identifiers, stages, duration, and error category; never log keys, full prompts, or database URLs.

- [ ] **Step 5: Verify and commit orchestration**

Run: `pnpm test tests/integration/match-runner.test.ts && pnpm typecheck`

Expected: all retry/idempotency scenarios pass.

```bash
git add src/services/match-runner.ts src/lib/logger.ts src/db/repositories.ts tests/integration/match-runner.test.ts
git commit -m "feat: orchestrate resumable match ticks"
```

---

### Task 7: Protected Scheduler, Administration, and Status Routes

**Files:**
- Create: `src/app/api/cron/tick/route.ts`
- Create: `src/app/api/admin/matches/route.ts`
- Create: `src/app/api/status/route.ts`
- Create: `src/lib/auth.ts`
- Test: `tests/unit/routes.test.ts`

**Interfaces:**
- Produces: `POST /api/cron/tick`, `POST /api/admin/matches`, and `GET /api/status`.
- Consumes: `MatchRunner`, `MatchRepository`, QStash signing keys, and `ADMIN_SECRET`.

- [ ] **Step 1: Write route-authentication tests**

Test that cron requests without a valid `Upstash-Signature` return 401, admin/status requests without `Authorization: Bearer <ADMIN_SECRET>` return 401, and authenticated handlers return typed JSON without exposing prompt text or credentials.

- [ ] **Step 2: Implement constant-time admin bearer validation**

```ts
// src/lib/auth.ts
import { timingSafeEqual } from "node:crypto";

export function hasAdminBearer(request: Request, secret: string) {
  const supplied = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  const a = Buffer.from(supplied);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

- [ ] **Step 3: Implement QStash signature verification**

Use `verifySignatureAppRouter` from `@upstash/qstash/nextjs` around the cron handler. Return 200 for `idle` or `completed`, and a non-2xx response only for retryable infrastructure failures. A fighter provider failure remains a successful completed tick.

- [ ] **Step 4: Implement match creation and status DTOs**

`POST /api/admin/matches` accepts `{ fighterTemplateIds: [string, string], startsAt: ISODate }`, selects/fixes the 20-market roster, and rejects creation if another match is scheduled/active. `GET /api/status` returns only `{ activeMatchId, latestCompletedSequence, nextDueAt, latestErrorCategory, latestErrorAt }`.

- [ ] **Step 5: Verify and commit protected routes**

Run: `pnpm test tests/unit/routes.test.ts && pnpm typecheck`

Expected: all unauthenticated requests fail closed.

```bash
git add src/app/api src/lib/auth.ts tests/unit/routes.test.ts
git commit -m "feat: expose protected match operations"
```

---

### Task 8: Public Read Models and Polling APIs

**Files:**
- Create: `src/services/read-models.ts`
- Create: `src/app/api/matches/current/route.ts`
- Create: `src/app/api/matches/[matchId]/route.ts`
- Test: `tests/unit/read-models.test.ts`

**Interfaces:**
- Produces: `ArenaDto` and `getArena(matchId)` containing match progress, fighters, positions, reveal events, roster, and result statistics.
- Public DTO contains escaped plain strings and no private prompts, raw model responses, secrets, or internal stack traces.

- [ ] **Step 1: Write a read-model privacy and ordering test**

```ts
it("returns newest-first reveals without private fields", async () => {
  const arena = await service.getArena(matchId);
  expect(arena.reveals.map((item) => item.sequence)).toEqual([3, 2, 1]);
  expect(JSON.stringify(arena)).not.toContain("rawOutput");
  expect(JSON.stringify(arena)).not.toContain("personalityPrompt");
});
```

- [ ] **Step 2: Implement the stable public DTO**

```ts
export interface ArenaDto {
  match: { id: string; status: string; startsAt: string; endsAt: string; completedTicks: number; totalTicks: 336 };
  fighters: Array<{ id: string; name: string; model: string; equity: string; pnl: string; fees: string; funding: string; maxDrawdown: string }>;
  positions: Array<{ fighterId: string; market: string; side: "long" | "short"; leverage: number; entry: string; mark: string; pnl: string }>;
  reveals: Array<{ id: string; sequence: number; occurredAt: string; fighterId?: string; kind: string; summary: string; reasoning?: string; trashtalk?: string }>;
  markets: Array<{ market: string; mark: string; change24h: string; funding: string }>;
  winnerId?: string;
}
```

Compute leader, PnL, max drawdown, fees, funding, failures, rejections, and liquidation totals server-side.

- [ ] **Step 3: Implement cache-safe public routes**

Return `Cache-Control: public, max-age=5, stale-while-revalidate=10`. `/api/matches/current` resolves the active or most recently completed match; `/api/matches/[matchId]` returns 404 for unknown IDs.

- [ ] **Step 4: Verify and commit reads**

Run: `pnpm test tests/unit/read-models.test.ts && pnpm typecheck`

Expected: PASS; DTO snapshots contain no forbidden fields.

```bash
git add src/services/read-models.ts src/app/api/matches tests/unit/read-models.test.ts
git commit -m "feat: add public arena read models"
```

---

### Task 9: Current Arena and Permanent Match UI

**Files:**
- Modify: `src/app/page.tsx`, `src/app/layout.tsx`, `src/app/globals.css`
- Create: `src/app/matches/[matchId]/page.tsx`
- Create: `src/components/arena-client.tsx`, `src/components/scoreboard.tsx`, `src/components/positions.tsx`, `src/components/reveal-feed.tsx`, `src/components/match-progress.tsx`
- Test: `tests/unit/components/scoreboard.test.tsx`, `tests/unit/components/reveal-feed.test.tsx`

**Interfaces:**
- Consumes: `ArenaDto` from Task 8.
- Produces: accessible responsive arena, ten-second polling, visible paper-trading disclaimer, and permanent match URL.

- [ ] **Step 1: Write component behavior tests**

```tsx
it("announces the leader and renders decimal equity", () => {
  render(<Scoreboard fighters={fighters} />);
  expect(screen.getByText(/Degen leads/i)).toBeInTheDocument();
  expect(screen.getByText("$1,184.00")).toBeInTheDocument();
});

it("renders a liquidation as a prominent feed event", () => {
  render(<RevealFeed reveals={[liquidationReveal]} />);
  expect(screen.getByText(/liquidated/i)).toHaveAttribute("data-event-kind", "liquidation");
});
```

- [ ] **Step 2: Implement the server-rendered current route and polling boundary**

`src/app/page.tsx` loads the current arena on the server. `ArenaClient` accepts that initial DTO, polls `/api/matches/current` every ten seconds while the tab is visible, pauses when hidden, and preserves the last good state on fetch failure with a small stale indicator.

- [ ] **Step 3: Implement the approved information hierarchy**

Order the page as: match day/countdown/status; two-column scoreboard; open positions; newest-first reveal feed; frozen market roster; paper-trading disclaimer. On narrow screens, scoreboard cards stack and the reveal feed remains before the roster.

- [ ] **Step 4: Implement permanent match routing**

`/matches/[matchId]` uses the same arena components with polling disabled for completed matches and displays final winner, return, drawdown, fees, funding, liquidations, rejections, and model failures.

- [ ] **Step 5: Run component and accessibility checks**

Run: `pnpm test tests/unit/components && pnpm typecheck && pnpm lint`

Expected: PASS; buttons/links have accessible names, positive/negative states do not rely on color alone, and feed events use semantic lists.

- [ ] **Step 6: Commit the arena UI**

```bash
git add src/app src/components tests/unit/components
git commit -m "feat: build live and replayable arena UI"
```

---

### Task 10: Share Image, Accelerated Match, and End-to-End Proof

**Files:**
- Create: `src/app/matches/[matchId]/opengraph-image.tsx`
- Create: `scripts/accelerated-match.ts`
- Create: `e2e/arena.spec.ts`, `playwright.config.ts`
- Modify: `README.md`
- Test: full unit/integration/e2e suite

**Interfaces:**
- Produces: deterministic fake-match script, result OG image, and deployment/runbook documentation.

- [ ] **Step 1: Implement the shareable result image**

Use Next.js `ImageResponse` at 1200×630. Render fighter names/models, final values, winner, match dates, and “Paper perps · Real Hyperliquid market data.” Do not fetch OpenRouter or Hyperliquid inside image generation; use the database read model.

- [ ] **Step 2: Implement an accelerated deterministic match script**

The script creates a local fixture match, advances stored fixture prices, and uses fake fighter decisions to guarantee: a filled open, a rejection, funding, a close, a liquidation, and final settlement. It must call the real runner and repositories, not insert final feed rows directly.

Run: `pnpm tsx scripts/accelerated-match.ts`

Expected: prints one match ID, 336 completed accelerated ticks, one liquidation, one rejection, and a winner; exits 0.

- [ ] **Step 3: Add Playwright coverage**

```ts
// e2e/arena.spec.ts
import { expect, test } from "@playwright/test";

test("shows a complete match narrative", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText(/Day 7 of 7/i)).toBeVisible();
  await expect(page.getByText(/liquidated/i)).toBeVisible();
  await expect(page.getByText(/paper trading/i)).toBeVisible();
  await expect(page.getByRole("heading", { name: /winner/i })).toBeVisible();
});
```

- [ ] **Step 4: Write the operational README**

Document prerequisites, environment variables, Neon migration/seed, QStash schedule `*/30 * * * *`, local fixture run, Vercel deployment, admin match creation request, status request, accounting rules, and explicit no-real-money boundary. Include the architecture flow from the approved design in Mermaid.

- [ ] **Step 5: Run the complete verification matrix**

```bash
pnpm test
pnpm typecheck
pnpm lint
pnpm build
pnpm tsx scripts/accelerated-match.ts
pnpm exec playwright test
git diff --check
```

Expected: every command exits 0; the accelerated match reports all required narrative/accounting events; Playwright reports the arena test passed.

- [ ] **Step 6: Commit the verified vertical slice**

```bash
git add src/app/matches scripts e2e playwright.config.ts README.md
git commit -m "feat: complete shareable agent fight club v1"
```

---

## Deployment Checkpoint

- [ ] Create Neon production database and run `pnpm db:migrate` followed by the idempotent fighter seed.
- [ ] Configure all `.env.example` variables in Vercel; ensure Preview and Production use separate OpenRouter keys.
- [ ] Deploy to Vercel and record the production URL in `NEXT_PUBLIC_APP_URL`.
- [ ] Create one QStash schedule targeting `POST <production-url>/api/cron/tick` with cron `*/30 * * * *`.
- [ ] Create the first match through the protected admin route and verify `/api/status` shows sequence 0 and the correct next due time.
- [ ] Observe the first two production ticks: one stored snapshot per tick, two decision rows, one simultaneous reveal, no duplicate account-event keys, and correct next due time.
- [ ] Post the permanent match URL only after the paper-trading disclaimer and OG image render correctly in a social-card debugger.
