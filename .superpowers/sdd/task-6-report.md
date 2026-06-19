# Task 6 Report — Resumable Match Runner

## Status

Implemented and verified the resumable match runner integration seam.

## Implementation

- Added `MatchRunner.runDueTick(now)` with explicit snapshot, account, decision, and settlement stages.
- Snapshot construction uses the claimed tick's exact `scheduledAt` half-hour boundary. The actual claim time remains in `claimedAt`, and stage duration is logged separately.
- Persists a successful snapshot before funding/liquidation processing or either model call.
- Starts all missing fighter calls concurrently and supplies the same stored snapshot object. Each response is persisted independently, allowing recovery after only one response is stored.
- Reuses stored snapshots and decisions. A five-minute claim lease prevents duplicate live workers while allowing stale work to be resumed.
- Converts typed `provider_error` and `malformed` results into persisted, publicly visible holds; neither fails settlement.
- Runs external snapshot/model calls outside database settlement transactions.
- Applies funding/liquidation and final decision settlement atomically, locking fighters and positions in stable ID order.
- Reconstructs `appliedFundingKeys` from durable funding events and `nextPositionSequence` from durable position-open events, preserving funding and deterministic UUID idempotency across restarts.
- Persists fills, rejections, account events, position projections, cash/equity projections, final position closure, match final values, and winner/draw state.
- Added structured JSON stage/failure logging without secrets, prompts, or connection strings.

## TDD evidence

RED:

- Added `tests/integration/match-runner.test.ts` before production code.
- First focused run failed at the expected missing-module boundary because `src/services/match-runner.ts` did not exist.
- The first full regression run subsequently exposed a real duplicate-claim race: the existing repository concurrency test expected one claim but received two. This drove the stale-claim lease fix.

GREEN:

- Focused runner suite: 7/7 passing.
- Focused runner + repository integration suites: 11/11 passing after the lease fix.
- Full suite: 78 passing, 1 pre-existing intentional skip, 0 failures.
- Typecheck: exit 0.
- ESLint: exit 0.
- `git diff --check`: exit 0.

## Covered scenarios

- Idle/no due tick.
- One exact-boundary snapshot and simultaneous model start.
- Delayed invocation still snapshots at scheduled time.
- Snapshot/price failure before model calls.
- Provider asymmetry: one visible hold while the other fighter fills.
- Crash/restart with one stored response; only the missing fighter is called.
- Duplicate invocation settles once.
- Older overdue ticks are skipped.
- Final tick rejects opens, force-closes positions, completes the match, and stores final values.

## Self-review notes

- Corrected immediate resumption of a live claim by introducing a bounded stale-claim lease.
- Made pre-decision funding/liquidation persistence transactional to eliminate a crash window between projection and idempotency-event writes.
- Ensured stable fighter/position lock order and exact-once completed transition.
- Confirmed no API keys, full prompts, or database URLs are logged.

## Known operational note

- Stale claimed work becomes eligible for retry after five minutes. This intentionally trades a short recovery delay for protection against concurrent duplicate model calls.
- Vitest prints an advisory that Vite now has native tsconfig-path support; it is unrelated to this task and does not affect exit status.
