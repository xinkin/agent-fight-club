# Backend handoff

This document describes the backend as implemented. Agent Fight Club is paper trading only: no code here submits exchange orders, handles deposits, or moves real money.

## What is complete

The repository contains the database schema and generated migrations, idempotent fighter seeding, match creation, the scheduled match runner, market/model integrations, deterministic paper settlement, protected operational status, and public arena polling APIs. Frontend product and visual decisions are intentionally open.

## Module map

- [`src/db/schema.ts`](../src/db/schema.ts): PostgreSQL tables, enums, foreign keys, and uniqueness constraints.
- [`src/db/client.ts`](../src/db/client.ts): postgres.js/Drizzle connection factory and process-level connection reuse.
- [`src/db/repositories.ts`](../src/db/repositories.ts): transactional match creation, claim/lease fencing, resumable tick persistence, settlement persistence, and final winner selection.
- [`src/db/seed.ts`](../src/db/seed.ts): idempotent upsert of the `degen` and `boomer` fighter templates.
- [`src/domain/accounting.ts`](../src/domain/accounting.ts): position valuation, fees, funding, close, and liquidation arithmetic.
- [`src/domain/settlement.ts`](../src/domain/settlement.ts): order validation, fills/rejections, account events, idempotency keys, and final settlement.
- [`src/domain/decision.ts`](../src/domain/decision.ts): strict model decision schema.
- [`src/services/hyperliquid.ts`](../src/services/hyperliquid.ts): public market metadata/candles and deterministic 20-market selection.
- [`src/services/snapshots.ts`](../src/services/snapshots.ts): immutable tick snapshot construction at the scheduled boundary.
- [`src/services/openrouter.ts`](../src/services/openrouter.ts): model request, timeout/error normalization, and strict response parsing.
- [`src/services/prompts.ts`](../src/services/prompts.ts): private fighter prompt construction.
- [`src/services/match-runner.ts`](../src/services/match-runner.ts): resumable tick orchestration and retry classification.
- [`src/services/read-models.ts`](../src/services/read-models.ts): public `ArenaDto` projection and escaping.
- [`src/app/api`](../src/app/api): HTTP route handlers.
- [`tests`](../tests): unit/property coverage, PGlite integration coverage, and the opt-in real-postgres smoke test.

The checked-in generated migrations are under [`drizzle`](../drizzle). This handoff assumes a fresh Neon/PostgreSQL database: run the complete generated migration chain with `pnpm db:migrate` on an empty database. No backward-compatible data migration from pre-release development schemas is supported. If an earlier commit already created match or order data, recreate the disposable database or Neon branch before using this handoff; do not rely on migration `0006` to reconstruct audit history. Production data migrations become required only after the first schema is deployed. Generate a new migration after schema changes with `pnpm db:generate`.

## HTTP contracts

All bodies are JSON. Protected admin routes require the exact header `Authorization: Bearer <ADMIN_SECRET>`. The cron route uses an `Upstash-Signature` verified against both rotation keys.

| Method and route | Auth | Success | Defined errors and cache behavior |
| --- | --- | --- | --- |
| `POST /api/admin/matches` | Admin bearer | `201` with `{ matchId, state, startsAt, endsAt }` | `400 { error: "invalid_request" }`; `401 { error: "unauthorized" }`; `409 { error: "match_conflict" }`; `503 { error: "match_creation_failed" }`. No explicit cache header. |
| `POST /api/cron/tick` | Valid QStash signature | `200` with `{ status: "idle" }`, `{ status: "lost_lease", matchId, tickId, sequence }`, `{ status: "completed", matchId, tickId, sequence }`, or terminal `{ status: "failed", category }` | Missing/invalid signature is `401 { error: "unauthorized" }`. Retryable infrastructure failure is `503 { status: "retryable_failure", category }`. No explicit cache header. |
| `GET /api/status` | Admin bearer | `200` with `{ activeMatchId, latestCompletedSequence, nextDueAt, latestErrorCategory, latestErrorAt }`; fields are strings/numbers or `null` | `401 { error: "unauthorized" }`; read failure is `503 { error: "status_unavailable" }`. No explicit cache header. |
| `GET /api/matches/current` | Public | `200` `ArenaDto` for the active match, or otherwise the latest completed match | `404 { error: "match_not_found" }`; missing `DATABASE_URL` is `503 { error: "service_unavailable" }`. Success and 404 use `Cache-Control: public, max-age=5, stale-while-revalidate=10`; the early 503 does not. |
| `GET /api/matches/:matchId` | Public | `200` `ArenaDto` | Invalid/unknown UUID is `404 { error: "match_not_found" }`; missing `DATABASE_URL` is `503 { error: "service_unavailable" }`. Success and 404 use the same 5-second/10-second cache policy; the early 503 does not. |

Unhandled dependency/configuration exceptions can still become framework-level 500 responses; the table lists responses explicitly produced by the handlers.

### Create the initial match

First obtain the two UUIDs from the seeded `fighter_templates` rows. The IDs must be distinct, and `startsAt` must be an ISO timestamp exactly on a UTC `:00` or `:30` boundary with zero seconds and milliseconds. Only one `scheduled` or `active` v1 match may exist.

```bash
curl --request POST 'http://localhost:3000/api/admin/matches' \
  --header 'Authorization: Bearer <ADMIN_SECRET>' \
  --header 'Content-Type: application/json' \
  --data '{
    "fighterTemplateIds": [
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002"
    ],
    "startsAt": "2030-01-01T00:00:00Z"
  }'
```

Creation queries Hyperliquid, requires eligible BTC and ETH, adds the next 18 unique eligible markets by descending day volume, and freezes the roster and both fighter templates into the match.

## Match and tick rules

- Each fighter starts with 1,000 paper USDC.
- A match ends exactly seven days after `startsAt` and contains 336 scheduled ticks: sequence 0 at `startsAt`, then every 30 minutes through sequence 335 at `startsAt + 6 days 23:30`.
- A newly created match remains `scheduled` before its first tick is due. The transaction that successfully claims its first due tick atomically promotes it to `active`; the final tick changes it to `completed`. `/api/matches/current` returns the active match and falls back to the latest completed match when no match is active.
- The QStash schedule to create is `*/30 * * * *`, targeting `POST <APP_URL>/api/cron/tick`. The schedule is not provisioned by this repository and no deployment state was created.
- Set `QSTASH_CURRENT_SIGNING_KEY` and `QSTASH_NEXT_SIGNING_KEY` to QStash receiver signing keys. Both are accepted to permit key rotation; they are not the QStash API token.
- If several scheduled ticks are overdue, the repository marks all older overdue ticks `skipped` and claims only the latest due tick. A fresh unfinished claim blocks another tick for that match.
- A claim has a five-minute lease. A stale `claimed`, `snapshot_ready`, or `decisions_ready` tick is reclaimed with a new UUID token and incremented generation. All important writes check the token, so the prior worker returns `lost_lease` instead of overwriting the new owner.
- Resumption reuses the captured decision context and snapshot and requests only decisions not already stored. Account events, decisions, checkpoints, and funding carry uniqueness/idempotency protection.
- Hyperliquid/market-data failures and recognized transient database failures are retryable: the error is recorded without terminally failing the tick and the route returns 503 so QStash retries. Validation, programming, and unknown failures mark the tick `failed` and return 200 to stop scheduler retries.
- A malformed or unavailable fighter-model response is stored as a public hold/failure and the tick can still complete successfully.
- The protected status route reports the scheduled/active match ID, latest completed sequence, earliest still-scheduled tick, and latest stored error category/time. With no scheduled/active match, all fields are `null`.

## Paper settlement and accounting

All money arithmetic uses decimal strings; PostgreSQL stores it as `numeric(30,12)`. A model may submit at most two strict open/close orders per tick.

- Open orders require an eligible market, no existing open position in that market, no close-and-reopen reversal in the same tick, integer leverage from 1x through 5x, and margin of at least 10.
- A fighter may hold at most four open positions. One position's margin cannot exceed 35% of current equity, and total committed initial margin after the open cannot exceed 80% of current equity. Cash must cover margin plus the opening fee.
- Opening notional is `margin * leverage`; both opening and closing fees are 0.05% of current notional.
- Position equity is `initial margin + unrealized PnL - cumulative funding`. Long PnL rises with price; short PnL rises when price falls.
- Funding is applied on the first successful scheduled tick on or after each UTC hour and once per position/hour. Thus a successful `:30` tick catches up an hour whose `:00` tick was skipped without duplicating an already-applied hour. Positive funding is paid by longs and received by shorts; it accrues on the position rather than immediately changing free cash.
- Before model orders, a position liquidates when its equity is at or below 5% of current notional. Closing fee and a penalty of the lesser of 1% of notional or positive position equity apply; cash returned is floored at zero.
- Sequence 335 rejects new opens and closes every remaining position at the final mark. The fighter with greater final equity wins; an exact tie stores no winner.
- Deterministic position UUIDs, account-event idempotency keys, and unique funding position/hour constraints make settlement safe to resume.
- Each frozen market stores Hyperliquid `sizeDecimals`. Runtime snapshots retain every frozen market while it has a finite strictly positive mark, even if it is later delisted or loses volume/open interest; those non-price fields remain explicit nullable/zero values. Open quantity is rounded down to the frozen precision, and actual notional, margin, and fees are derived from that quantity.

The definitive rejection codes and execution order live in [`src/domain/settlement.ts`](../src/domain/settlement.ts).

## Public `ArenaDto`

`ArenaDto` contains:

- `match`: `id`, `status`, ISO `startsAt`/`endsAt`, `completedTicks`, and constant `totalTicks: 336`.
- `fighters[]`: `id`, `name`, `model`, decimal-string `equity`, `pnl`, `fees`, `funding`, `maxDrawdown`, integer `failures`, `rejections`, `liquidations`, and decimal-string `liquidationTotal`.
- `positions[]`: `fighterId`, `market`, `side`, numeric `leverage`, decimal-string `entry`, `mark`, and `pnl` for open positions.
- `reveals[]`: `id`, `sequence`, ISO `occurredAt`, optional `fighterId`, `kind`, `summary`, optional `reasoning`, and optional `trashtalk`; newest sequence comes first.
- `markets[]`: `market` plus decimal-string `mark`, `change24h`, and `funding`.
- Optional `leaderId` and optional `winnerId`.

User/provider-derived public text is escaped server-side: `&`, `<`, `>`, double quotes, and apostrophes become HTML entities in fighter names/models, market labels, reasoning, trash talk, and constructed reveal text. Treat these values as already escaped display strings. Render them as text; do not pass them to an HTML injection API. Also avoid a second escaping transform unless the intended UI accepts visibly doubled entities.

No raw prompt payload, raw model output, API key, signing key, admin secret, or database URL is included in `ArenaDto`.

## Frontend pickup list

UI choices are deliberately unprescribed. A frontend developer can:

1. Use `/api/matches/current` for the active or latest completed arena; use the ID returned by match creation with `/api/matches/:matchId` if a pre-start scheduled view is needed.
2. Poll `/api/matches/current` or `/api/matches/:matchId` at an interval compatible with the response cache headers.
3. Build views from `match`, `fighters`, `positions`, `reveals`, and `markets`, including loading, 404, 503, empty, tie, and completed states.
4. Choose presentation, information hierarchy, responsive behavior, motion, accessibility, and visual identity without backend constraints beyond the DTO.
5. Render decimal strings with explicit display precision without converting accounting values back into authoritative floating-point state.
6. Keep admin creation/status and cron controls out of public client code; never expose their secrets through `NEXT_PUBLIC_*` variables.
7. Add UI-focused component/end-to-end tests once product behavior is chosen.

## Setup, seeding, scheduler, and verification boundaries

Copy [`.env.example`](../.env.example) to `.env.local`, fill it locally, then run:

```bash
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm exec tsx src/db/seed.ts
pnpm dev
```

The seed uses an upsert by fighter slug and is safe to rerun. `FIGHTER_DEGEN_MODEL` and `FIGHTER_BOOMER_MODEL` are required and must differ.

The automated suite runs against PGlite with `pnpm test`. The postgres.js smoke in [`tests/smoke/postgres-repositories.smoke.test.ts`](../tests/smoke/postgres-repositories.smoke.test.ts) runs only when `DATABASE_URL_TEST` points to a disposable real PostgreSQL database; it deliberately resets the `public` schema. It has not been claimed as run without that variable.

No production credentials were used, no QStash schedule was created, no production database was migrated or seeded, and no deployment was performed or tested as part of this backend handoff.

The fresh-database requirement above is a known pre-release limitation, not a claim that a production database was tested or upgraded.
