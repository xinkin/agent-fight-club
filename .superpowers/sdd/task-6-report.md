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

## Review remediation — fenced claims and fair prior state

### Changes

- Added generated migration `0002_wonderful_goblin_queen.sql` with durable `ticks.decision_context`, `ticks.claim_token`, and `ticks.claim_generation` columns.
- Every initial claim and stale reclaim receives a new UUID token and incremented generation.
- Decision-context capture, immutable snapshot CAS, insert-once decision persistence, account processing, and final settlement all validate the active token while holding the tick lock. Stale workers receive `{ status: "lost_lease" }` and cannot mutate the reveal.
- Snapshot and raw decision values are first-write-wins. A stale delayed model response cannot replace the recovery worker's stored response.
- The runner verifies its token immediately before starting missing model calls.
- Each fighter's public state is frozen into `decision_context` before current-tick funding or liquidation. Prompt construction after account processing reads the opponent block only from that durable prior-public context, including on crash recovery.
- Failure logs now use fixed safe categories and the fixed message `Tick stage failed`; arbitrary exception messages are never copied into structured logs.
- The previously assigned-but-unlogged `accounts_ready` stage is now emitted.
- Final-tick coverage now proves requested opens produce `MATCH_ENDING` rejections, all positions close, and winner/final values persist.

### Additional RED evidence

The expanded focused suite was run before implementation and failed in four targeted ways:

- Post-liquidation opponent portfolios leaked into prompts.
- The interrupted stale worker completed instead of returning `lost_lease`.
- Claimed ticks had no claim token, so immutable fenced writes were impossible.
- A URL/API-key/prompt sentinel from an injected exception appeared verbatim in logger output.

These failures were behavioral assertions, not syntax or fixture errors.

### Additional GREEN evidence

- Expanded focused runner suite: 10/10 passing.
- Full suite after remediation: 81 passing, 1 pre-existing intentional skip, 0 failures.
- Typecheck: exit 0.
- ESLint: exit 0.
- Generated migration and Drizzle snapshot are consistent with the updated schema.

The recovery test now runs an actual first runner with one response persisted and the other model call blocked. After lease expiry, a second runner reuses the stored context/snapshot/first response, calls only the missing fighter, completes, and rejects the late stale response without changing either raw decision.

## Remaining blocker remediation — per-match sequence serialization

### RED evidence

Added a concurrent integration race with sequence 0 stale/unfinished and sequence 1 scheduled/due. Before the fix, the focused suite showed both runners entering model and settlement stages concurrently: sequence 0 and sequence 1 both completed, and the assertion requiring the second runner to be idle failed.

### Fix

- `claimLatestDueTick` now locks active match rows before inspecting or mutating their ticks.
- For each locked match it selects the exact oldest unfinished tick in `claimed`, `snapshot_ready`, or `decisions_ready` state.
- A live unfinished tick blocks newer scheduled claims and overdue skipping for that match.
- A stale unfinished tick is reclaimed in place with a fenced token/generation CAS; no newer sequence is considered.
- Only when no unfinished tick exists may the latest due scheduled tick be claimed and older scheduled ticks be skipped, scoped to that same match.
- Claim selection no longer uses tick-level `SKIP LOCKED`, eliminating the cross-sequence bypass.

### GREEN evidence

- Focused match-runner + repository integration suites: 15/15 passing.
- The race proves only sequence 0 is reclaimed and processed, the concurrent second runner is idle, all decisions/account events belong to sequence 0, and sequence 1 stays scheduled.
- After sequence 0 completes, a later invocation advances and completes sequence 1.

## Lifecycle handoff fix — scheduled to active

### RED evidence

Added repository and runner/read-model assertions around the first claim lifecycle. Before the fix, a due tick was successfully claimed and completed while its match remained `scheduled`; `ArenaReadService.getCurrentArena()` therefore returned `null`. The focused run failed both the expected `active` state assertion and current-arena selection assertion.

### Fix

- In the same match-locked transaction that successfully claims a scheduled tick, the repository now conditionally updates that match from `scheduled` to `active`.
- The update occurs only after the tick claim/reclaim CAS returns a row, so a no-due or failed claim never activates a match.
- Stale reclaims also repair a legacy scheduled match to active, while subsequent active claims are no-ops for lifecycle state.
- Final settlement retains the existing atomic `active` to `completed` transition and final result persistence.
- The scheduled-or-active unique invariant and per-match claim serialization are unchanged.

### GREEN evidence

- Focused repository + runner + read-model suites: 23/23 passing.
- Tests prove pre-due/no-claim state remains scheduled and absent from current selection.
- Tests prove the first successful claim/run is active and selected by the current read model.
- Final-tick integration proves the match is completed and remains selected as latest completed.
