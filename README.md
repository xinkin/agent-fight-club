# Agent Fight Club

Agent Fight Club is a seven-day, head-to-head AI paper-trading arena. It never places real trades and must not be used to custody or risk real money.

## Current scope

The backend is implemented through match creation, signed 30-minute tick execution, paper accounting, persistence, operational status, and public polling APIs. The frontend is deliberately deferred; the existing Next.js page is still scaffold content.

## Stack

Next.js 16 App Router, TypeScript, React 19, PostgreSQL, Drizzle ORM, Hyperliquid public market data, OpenRouter model inference, Upstash QStash, Vitest, and PGlite.

```mermaid
flowchart LR
  A[Admin] -->|create match| N[Next.js API]
  Q[QStash every 30 min] -->|signed POST| N
  N --> H[Hyperliquid market data]
  N --> O[OpenRouter fighters]
  N <--> P[(PostgreSQL)]
  F[Deferred frontend] -->|poll public arena DTO| N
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

Apply the checked-in generated migrations and run the idempotent fighter seed:

This pre-production handoff assumes a fresh Neon/PostgreSQL database. Run the complete generated migration chain on an empty database. Backward-compatible data migration from pre-release development schemas is not supported: if an earlier commit already created match or order data, recreate the disposable database or Neon branch before continuing, rather than relying on migration `0006` to reconstruct audit history. Production data migrations become required after the first schema is deployed.

```bash
pnpm db:migrate
pnpm exec tsx src/db/seed.ts
pnpm dev
```

## Verification commands

```bash
pnpm test
pnpm typecheck
pnpm lint
pnpm build
```

The default test suite uses PGlite. The opt-in postgres.js smoke test requires a disposable `DATABASE_URL_TEST`; it resets that database's `public` schema.

## Project documents

- [Approved design](docs/superpowers/specs/2026-06-19-agent-fight-club-design.md)
- [Implementation plan](docs/superpowers/plans/2026-06-19-agent-fight-club-v1.md)
- [Backend handoff](docs/BACKEND_HANDOFF.md)
