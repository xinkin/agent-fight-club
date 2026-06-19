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
