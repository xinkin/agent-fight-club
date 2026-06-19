# Task 7 Report — Protected Scheduler, Administration, and Status Routes

## Status

Implemented, self-reviewed, and verified the three protected operational routes.

## Scope delivered

- Added constant-time `Authorization: Bearer` validation for the admin and status routes.
- Added official `verifySignatureAppRouter` QStash verification for the cron route, including real HS256 request-signature coverage. Missing and invalid signatures fail closed with `401`.
- Kept route modules testable through dependency-injected handler factories while preserving valid production App Router exports.
- Added the cron adapter around `MatchRunner.runDueTick`. Idle, completed, and lost-lease results remain successful deliveries; escaped infrastructure failures return a minimal retryable `503`. Typed fighter provider failures remain completed ticks through the runner contract.
- Added strict match-creation JSON validation for two distinct UUID template IDs and an ISO timestamp. The route derives the current deterministic 20-market Hyperliquid roster and passes the frozen market symbols to `MatchRepository.createMatch`.
- Converts the database's one-scheduled-or-active-v1-match unique constraint into a clean `409 { error: "match_conflict" }` response.
- Added the protected status adapter with an allowlisted DTO containing only `activeMatchId`, `latestCompletedSequence`, `nextDueAt`, `latestErrorCategory`, and `latestErrorAt`.
- Production dependency and environment construction remains inside request handling rather than module-load test seams. Cron domain dependencies are constructed only after QStash verification succeeds.

## TDD evidence

RED:

```text
pnpm test tests/unit/routes.test.ts
```

The first run failed at the expected missing-module boundary because `src/app/api/admin/matches/route.ts` did not exist. This established that no protected route implementation was present.

GREEN:

After the minimal route factories, official signature wrapper, auth helper, and production handlers were added, the same command reported 1 test file passed and 10 tests passed.

The route suite covers exact bearer validation, unsigned/invalid/valid QStash requests, minimal cron success DTOs, retryable cron failures, provider-failure completion semantics, unauthenticated admin/status requests, strict admin input, current 20-market selection, conflict mapping, and status response allowlisting.

## Correction cycles

- The first typecheck identified an unnecessary index-signature intersection on the injectable status reader. The boundary was narrowed to the exact operational status interface; focused tests and typecheck then passed.
- The first production build without required environment variables failed through the repository's strict environment parser. Re-running with the complete required environment verified the build correctly. No credentials were added to source or test responses.
- Removing an unused cron parameter initially narrowed the inferred test-handler signature. Restoring the explicit `Request` parameter and consuming it with `void request` fixed both the typecheck and lint contract.
- Self-review moved cron runner/database construction behind successful QStash verification and ensured dependency-construction failures are classified as retryable infrastructure responses rather than authentication failures.

## Final verification

Fresh fail-fast command sequence before commit:

```text
pnpm test tests/unit/routes.test.ts
pnpm test
pnpm typecheck
pnpm lint
pnpm build
git diff --check
```

Results:

- Focused routes: 1 file passed, 10 tests passed.
- Full suite: 12 files passed, 1 existing Postgres smoke file skipped; 92 tests passed, 1 skipped.
- TypeScript: passed.
- ESLint: passed with zero warnings/errors.
- Next.js production build: passed and emitted all three API routes as dynamic routes.
- Whitespace check: passed.

Vitest continues to print the repository's existing informational warning about native Vite tsconfig-path support; it does not affect exit status.

## Self-review

- Confirmed the QStash verification uses both current and next signing keys and executes before cron domain dependencies.
- Confirmed admin/status use timing-safe secret comparison and return no secret-dependent detail on failure.
- Confirmed route responses are constructed from explicit allowlists and cannot serialize prompt payloads, provider metadata, connection strings, or credentials accidentally returned by a dependency.
- Confirmed admin conflict detection is scoped to the named partial unique constraint, not every database uniqueness error.
- Confirmed infrastructure exceptions never expose messages or stack traces.

## Concern / handoff note

- The status reader reports the latest stored `ticks.error` category and timestamp for the scheduled/active match. The current runner logs escaped infrastructure failures but does not itself persist `ticks.error`; until a persistence path records that field, those two status values remain `null`. This is an upstream observability persistence gap rather than a route leak or authentication failure.

## Review remediation — constant-time auth, typed retry policy, and durable status errors

The earlier concern above is resolved by this remediation.

### Changes

- Bearer validation now hashes both supplied and expected values to fixed-length SHA-256 digests before `timingSafeEqual`; it has no token-length early return. Empty, short, long, wrong same-length, and equal credentials are covered.
- Admin and status production adapters reject missing/invalid bearer credentials, including a missing configured secret, before strict env parsing, market-provider creation, or database access.
- Added one lazy production database singleton used by all three operational routes instead of constructing a new postgres.js pool per request.
- Added `TickExecutionError` with fixed `category` and `retryable` fields plus a fixed safe message. Hyperliquid/current-market failures and known Postgres/network transport codes are retryable. Zod/snapshot-input validation, programming errors, and unknown errors are terminal.
- Database failures thrown before a tick can be claimed are also wrapped in the typed boundary. Original messages, URLs, credentials, and stack detail do not enter cron DTOs or structured logs.
- Added claim-fenced `recordTickFailure`. It stores only `{ category, occurredAt }`. Retryable failures preserve `claimed`, `snapshot_ready`, or `decisions_ready` state for stale-lease resumption; terminal failures transition the tick to `failed`, and the old claim cannot overwrite the terminal record.
- Status reads the durable `occurredAt` value rather than inferring occurrence from a row update timestamp. An integration test drives a real runner market failure, inspects the stored error, and verifies the protected status read model.
- Cron returns `503` only for typed retryable errors. Typed terminal errors and untyped unknown errors receive safe `200 { status: "failed", category }` acknowledgements so QStash does not retry indefinitely.
- Expanded route coverage for idle, lost lease, retryable and terminal errors, next-key QStash rotation, duplicate fighter IDs, UTC half-hour starts, error/status allowlisting, and production auth ordering.

### RED evidence

Initial review suite:

```text
pnpm test tests/unit/routes.test.ts tests/integration/match-runner.test.ts
```

Observed 6 targeted failures: `TickExecutionError` and production-order factories did not exist, cron treated all exceptions as retryable infrastructure, runner exceptions were not persisted/classified, and no typed safe error replaced the original message.

Transport/programming classifier regression:

```text
pnpm test tests/integration/match-runner.test.ts -t "classifies database transport"
```

Observed the real postgres.js `CONNECTION_CLOSED` code classified as terminal `unknown`, proving the initial SQLSTATE-only list did not cover driver transport failures.

Boundary/fence regression:

```text
pnpm test tests/unit/routes.test.ts tests/integration/match-runner.test.ts
```

Observed 4 targeted failures: non-half-hour admin input reached the provider, pre-claim DB failures escaped unwrapped, non-retryable snapshot validation was treated as transient market data, and a terminal tick's old token could overwrite the stored error.

Missing-secret fail-closed regression:

```text
pnpm test tests/unit/routes.test.ts -t "configured admin secret is absent"
```

Observed env parsing on an unauthenticated request when both the configured secret and supplied token were empty. The production wrappers now hash the request as usual and explicitly reject an absent configured secret before env/DB construction.

### GREEN evidence

Focused review suite after the fixes:

```text
pnpm test tests/unit/routes.test.ts tests/integration/match-runner.test.ts
```

Result: 2 files passed, 32 tests passed.

Fresh fail-fast final verification:

```text
pnpm test tests/unit/routes.test.ts tests/integration/match-runner.test.ts
pnpm test
pnpm typecheck
pnpm lint
pnpm build
git diff --check
```

Results:

- Focused routes/runner: 2 files passed, 32 tests passed.
- Full suite: 12 files passed and 1 existing Postgres smoke file skipped; 103 tests passed, 1 skipped.
- TypeScript: passed.
- ESLint: passed with zero warnings/errors.
- Next.js production build: passed; all three operational routes remain dynamic App Router endpoints.
- Whitespace check: passed.

### Remaining operational note

- Failures before a tick is successfully claimed (for example, a database connection outage during claim selection) are safely typed as retryable but cannot be persisted to a tick because no active claim exists yet. QStash receives `503` and retries; once a claim exists, all subsequent operational errors use the fenced persistence path.
