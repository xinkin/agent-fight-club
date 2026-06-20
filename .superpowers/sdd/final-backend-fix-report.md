# Final backend fix report

## Scope and outcome

Implemented every item in `final-backend-review-findings.md` without weakening tick fencing, transactional settlement, hourly funding idempotency, simultaneous-decision fairness, or prompt privacy.

## Fixes

1. Split Hyperliquid creation eligibility from runtime context normalization. Runtime contexts retain delisted/illiquid frozen markets when their mark is finite and strictly positive; volume/open interest remain explicit nullable/zero values. Invalid positive-mark boundary cases are rejected.
2. Floor every scheduled snapshot timestamp to its UTC hour. The existing position/hour key prevents duplicate funding, while a successful `:30` tick catches a skipped `:00` tick.
3. Carry `sizeDecimals` from roster selection through `match_markets`, snapshots, domain settlement, positions, fills, funding, and valuation. Quantity rounds down; zero quantity rejects; actual notional, margin, and fees derive from quantized quantity and remain canonical Decimal strings.
4. Capture opponent state from the previous completed snapshot, including per-position and total PnL. Build each fighter's own prompt state after current funding/liquidation with equity, fees, funding, recent public actions, latest rejection, and latest model-error state. Both prompts retain the same snapshot and neither receives the opponent's current decision.
5. Omit `leaderId` on exact equity ties.
6. Persist close/liquidation/final-settlement `realizedPnl` into the closed position row.
7. Updated `docs/BACKEND_HANDOFF.md` for first-successful-tick hourly funding and frozen runtime/precision behavior.
8. Generated Drizzle migration `0004_dapper_cannonball.sql` and matching snapshot/journal metadata. The migration backfills legacy nullable precision to 12 before enforcing `NOT NULL`.

## RED evidence

Initial regression run:

`pnpm test tests/unit/hyperliquid.test.ts tests/unit/snapshots.test.ts tests/unit/settlement.test.ts tests/unit/read-models.test.ts`

- 4 files failed; 5 tests failed and 37 passed.
- Failures proved the missing runtime-context API, frozen delisted-market stall, unquantized quantity/economics, missing zero-quantity rejection, and tie `leaderId` bug.

Old-behavior mutation check:

`pnpm test tests/integration/repositories.test.ts tests/integration/match-runner.test.ts tests/unit/read-models.test.ts`

- 3 files failed; 4 tests failed and 22 passed.
- Failures proved previous-position PnL was not hardcoded, rich own prompt state was required for both fighters, a `:30` tick must apply the floored hour, and exact ties must omit `leaderId`.

Realized-PnL mutation check:

`pnpm test tests/integration/match-runner.test.ts -t "persists previous public context"`

- The selected test failed at the closed-position `realizedPnl` assertion when the persistence assignment was removed.

## GREEN evidence

Focused required suites:

`pnpm test tests/unit/hyperliquid.test.ts tests/unit/snapshots.test.ts tests/unit/accounting.test.ts tests/unit/accounting.property.test.ts tests/unit/settlement.test.ts tests/integration/repositories.test.ts tests/integration/match-runner.test.ts tests/unit/prompts.test.ts tests/unit/read-models.test.ts`

- 9 files passed; 83 tests passed.

Full verification:

- `pnpm test`: 13 files passed, 1 environment-gated file skipped; 120 tests passed, 1 skipped.
- `pnpm typecheck`: passed (`tsc --noEmit`).
- `pnpm lint`: passed with zero errors and zero warnings.
- `pnpm build`: passed with non-secret fixture environment values required by build-time environment validation.
- `git diff --check`: passed.

## Remaining concerns / honest limitations

- The real PostgreSQL smoke test remains environment-gated and was not run. The full test result's single skip is that smoke test; this report does not claim live PostgreSQL verification.
- The migration uses precision 12 only as a compatibility backfill for pre-existing rows that were created before precision was persisted. All newly created matches freeze the actual Hyperliquid `sizeDecimals` value.
- Vitest prints an informational Vite `vite-tsconfig-paths` deprecation notice; it is unrelated to these fixes and does not fail lint, tests, typecheck, or build.

## Final accounting edge fixes (2026-06-20)

### Scope and implementation

1. Open-order settlement now validates request shape first, quantizes quantity down to the frozen market precision, derives actual notional/margin/opening fee from that quantity, and only then evaluates the $10 minimum, available cash, 35% single-position cap, and 80% committed-margin cap. Quantized margin `9.99` rejects; exact `10` fills.
2. Added `funding_hour_processings`, with a unique `(match_fighter_id, funding_hour)` index and references to the processing tick and fighter. `applyFundingAndLiquidations` claims this marker inside the existing fenced settlement transaction before applying funding.
3. Funding is only supplied to domain settlement when the current transaction wins that per-fighter/hour claim. Decision settlement no longer reapplies hourly funding, so a position opened after a completed `:00` risk pass cannot be charged retroactively at `:30`.
4. If `:00` was skipped, the first successful `:30` tick claims the canonical `:00` marker and funds positions that were already open. Retrying the same risk stage observes the marker and does not duplicate funding.
5. Generated Drizzle migration `0005_worried_hellfire_club.sql` with matching snapshot and journal metadata.

### RED evidence

The first attempted run could not execute because this non-interactive shell did not expose `pnpm`; the workspace's bundled Node/pnpm runtime was then placed on `PATH`. This was an environment failure and was not counted as product RED evidence.

Behavioral RED run, before production changes:

`pnpm test -- tests/unit/settlement.test.ts tests/integration/match-runner.test.ts`

- Exit 1.
- 2 intended failures; 121 tests passed and 1 environment-gated test skipped in the script-wide run.
- `rejects when quantization lowers actual margin below the minimum` received no rejection instead of `MINIMUM_MARGIN`, proving requested margin was checked before quantized actual margin.
- `does not retroactively fund a position opened after the hour was processed` produced one funding event instead of zero, proving position/hour event keys alone did not represent an already-processed empty hour.

### GREEN evidence

Focused accounting/repository/runner verification:

`pnpm exec vitest run tests/unit/settlement.test.ts tests/unit/accounting.property.test.ts tests/integration/repositories.test.ts tests/integration/match-runner.test.ts`

- 4 files passed; 50 tests passed.
- Includes actual-economics assertions for cash, 35%, and 80% limits, durable marker assertions, skipped-`:00` catch-up, no retroactive funding, and retry idempotency.

Full verification after implementation:

- `pnpm test`: 13 files passed, 1 environment-gated file skipped; 124 tests passed, 1 skipped.
- `pnpm typecheck`: passed after widening the integration helper to the real two-argument snapshot builder signature.
- `pnpm lint`: passed with zero errors and warnings.
- `pnpm build`: passed with non-secret fixture values for build-time environment validation.
- `git diff --check`: passed.

### Remaining concerns / honest limitations

- The real PostgreSQL smoke test remains environment-gated; PGlite migration and integration coverage passed, but this run does not claim live PostgreSQL verification.
- Vitest continues to print the pre-existing informational `vite-tsconfig-paths` notice.

## Final review blockers: resumable post-risk failures and faithful requested orders (2026-06-20)

### Scope and implementation

1. The runner now records when the fenced funding/liquidation transaction has committed. Any later orchestration or settlement exception is forced to retryable while preserving its safe category, unfinished tick state, claim fencing, frozen snapshot, and pre-risk decision context. The cron route already maps retryable `TickExecutionError` values to HTTP 503.
2. Added `orders.order_index` and `orders.requested_margin`, plus a unique `(decision_id, order_index)` constraint. Generated Drizzle migration `0006_true_songbird.sql` and matching snapshot/journal metadata; the migration safely backfills indexes for existing rows before enforcing `NOT NULL`.
3. Requested fills now carry `orderIndex` through pure settlement. Persistence writes exactly one order row per original decision order, retaining the original `open`/`close` action, requested side/margin/leverage, result status/reason, filled quantity, resulting position, and account-event link where applicable.
4. Automatic liquidations and final-settlement closes remain engine account events/fills and never create requested-order rows. Read-model fixtures were updated to the new faithful shape.

### RED evidence

`pnpm test tests/integration/match-runner.test.ts`

- Exit 1 with 2 intended failures and 18 passing tests.
- The post-risk `TypeError` remained `retryable: false`, proving a committed liquidation/funding pass could be hidden behind a terminal failed tick.
- Stored order rows had no `orderIndex`, and rejected requests replaced their original action with `"rejected"`, proving the audit log was derived rather than faithful.

### GREEN evidence

Focused settlement/repository/runner/read-model verification:

`pnpm exec vitest run tests/integration/match-runner.test.ts tests/integration/repositories.test.ts tests/unit/settlement.test.ts tests/unit/accounting.property.test.ts tests/unit/read-models.test.ts`

- 5 files passed; 56 tests passed.
- The recovery case injects a normally terminal programming error after risk commit, confirms retryable classification, oldest-tick serialization, unchanged pre-risk public context, no duplicate funding/liquidation, no engine-generated orders, and successful recovery of the same reveal.
- The requested-order case covers filled open, filled close, rejected open, rejected close, original action/index, requested leverage/margin/side, position/event links, and uniqueness by decision/index.

Full verification:

- `pnpm test`: 13 files passed, 1 environment-gated file skipped; 126 tests passed, 1 skipped.
- `pnpm typecheck`: passed (`tsc --noEmit`).
- `pnpm lint`: passed with zero errors and warnings.
- `pnpm build`: passed with non-secret fixture environment values required by build-time validation.
- `git diff --check`: passed.

### Remaining concerns / honest limitations

- The real PostgreSQL smoke test remains environment-gated and was not run; PGlite executed the complete generated migration chain and all integration suites.
- Vitest prints the pre-existing informational `vite-tsconfig-paths` notice.

## Fresh-database handoff clarification (2026-06-20)

`README.md` and `docs/BACKEND_HANDOFF.md` now state that this pre-production handoff requires a fresh Neon/PostgreSQL database and the complete generated migration chain on an empty database. Pre-release schemas are not supported by backward-compatible data migrations; anyone who ran an earlier commit and created match/order data must recreate the disposable database or Neon branch instead of relying on `0006` to reconstruct audit history. Production data migrations become required after the first deployed schema.

Fresh verification:

- `pnpm typecheck`: passed (`tsc --noEmit`).
- `pnpm lint`: passed (`eslint`).
- `git diff --check`: passed.
- Local Markdown path audit for the README and backend handoff: all paths exist.

No live or production PostgreSQL database was tested for this documentation-only clarification.
