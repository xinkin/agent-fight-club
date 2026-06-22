# Agent Fight Club

Agent Fight Club is a seven-day, head-to-head AI paper-trading arena. Two model-powered fighters trade a frozen roster of Hyperliquid markets under deterministic house rules while the arena turns their decisions, positions, lead changes, rejections, and liquidations into a replayable match.

It never places real trades, custodies funds, or risks real money.

## What is included

- An interactive match replay with a scrub-able equity spine, event markers, playback controls, fighter scorecards, positions, reveals, and a frozen market roster.
- A deterministic paper-trading engine with margin limits, fees, funding, liquidation, final settlement, and auditable account events.
- Resumable 30-minute tick execution with lease fencing and idempotent persistence.
- Hyperliquid public market data, OpenRouter model inference, PostgreSQL persistence, and signed Upstash QStash scheduling.
- Protected match administration and status routes plus public arena polling APIs.

## Current integration status

The arena currently renders a deterministic demo replay so the complete seven-day experience can be explored locally. The backend separately exposes live arena data through `/api/matches/current` and `/api/matches/:matchId`; wiring that polling data into the replay UI is the next integration step.

## Stack

Next.js 16 App Router, TypeScript, React 19, Tailwind CSS 4, PostgreSQL, Drizzle ORM, Hyperliquid public market data, OpenRouter, Upstash QStash, Vitest, and PGlite.

```mermaid
flowchart LR
  A[Admin] -->|create match| N[Next.js API]
  Q[QStash every 30 min] -->|signed POST| N
  N --> H[Hyperliquid market data]
  N --> O[OpenRouter fighters]
  N <--> P[(PostgreSQL)]
  N --> R[Public arena API]
  D[Deterministic demo replay] --> F[Interactive arena]
  R -. next integration step .-> F
```

## Local setup

Prerequisites: Node.js 20.9 or newer, pnpm via Corepack, and PostgreSQL.

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env.local
```

Configure these variables from [`.env.example`](.env.example); do not commit their values:

```text
DATABASE_URL
OPENROUTER_API_KEY
QSTASH_CURRENT_SIGNING_KEY
QSTASH_NEXT_SIGNING_KEY
ADMIN_SECRET
NEXT_PUBLIC_APP_URL
FIGHTER_DEGEN_MODEL
FIGHTER_BOOMER_MODEL
```

`ADMIN_SECRET` must contain at least 32 characters. `NEXT_PUBLIC_APP_URL` must be an absolute URL. The two fighter model identifiers must be different.

Apply the checked-in migrations, seed the two fighter templates, and start the app:

```bash
pnpm db:migrate
pnpm exec tsx src/db/seed.ts
pnpm dev
```

The current pre-production migration chain expects a fresh PostgreSQL database. Recreate disposable development databases created from earlier schemas instead of treating migration `0006` as a backward-compatible production upgrade.

## Verification

```bash
pnpm test
pnpm typecheck
pnpm lint
pnpm build
```

The default test suite uses PGlite. The optional postgres.js smoke test requires a disposable `DATABASE_URL_TEST` and resets that database's `public` schema.
