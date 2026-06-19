# Task 3 Report: Decimal Accounting and Settlement Engine

## Status

Implemented the pure, framework/database-independent v1 paper-perpetual accounting and settlement core. All external decimal values are canonical strings; all calculations use Decimal.js configured to precision 40 and half-up rounding.

## Delivered

- `src/domain/decimal.ts`: Decimal construction and canonical 12-decimal string serialization (including negative-zero normalization).
- `src/domain/types.ts`: portfolio, position, snapshot, order, and decision contracts.
- `src/domain/accounting.ts`: open, valuation, funding, close, and liquidation formulas.
- `src/domain/settlement.ts`: immutable ordered settlement, pre-order equity limits, funding idempotency, pre-order liquidation, final forced close, deterministic position/event IDs, audit metadata, and event replay.
- `tests/unit/accounting.test.ts`: exact worked examples for fees, PnL, funding, close, maintenance equality, and penalty cap.
- `tests/unit/settlement.test.ts`: ordered close/open settlement, rejection codes, same-tick reversal, final settlement, and reopen key uniqueness.
- `tests/unit/accounting.property.test.ts`: cash/position invariants, funding retry idempotency, liquidation ordering, margin/position caps, audit components, and event replay equality.

## Rule coverage

- 5 bps opening and closing fees.
- Long/short unrealized PnL without binary floating point.
- Positive funding charges longs and credits shorts; negative rates naturally reverse direction.
- Funding application keyed by position and UTC hour, retained in portfolio projection for retry safety.
- 5% current-notional maintenance check using `equity <= maintenance`.
- 1% current-notional liquidation penalty capped at positive remaining position equity.
- Cash is floored at zero when isolated equity is exhausted.
- Orders execute in array order against the portfolio produced by prior orders.
- Eligible market, existing/missing position, same-tick reversal, integer leverage 1–5, minimum 10 USDC, sufficient cash including opening fee, 35% per-position margin, 80% total committed margin, and four-position cap.
- Funding and liquidation precede fighter orders.
- Final ticks reject opens and force-close all remaining positions.
- Inputs are not mutated; results contain a new portfolio plus fills, rejections, and account events.
- Position sequence survives close/reopen cycles so idempotency keys do not collide.
- Audit events include fee/margin/funding/liquidation components and replay to the same portfolio projection.

## TDD evidence

1. Accounting RED: `pnpm test tests/unit/accounting.test.ts` failed because `@/domain/accounting` did not exist.
2. Accounting GREEN: after the minimal Decimal helpers/formulas, 5 accounting examples passed. A mistaken equality fixture was corrected from a non-boundary case to exact `equity = maintenance` before proceeding.
3. Settlement RED: `pnpm test tests/unit/settlement.test.ts` failed because `@/domain/settlement` did not exist.
4. Settlement GREEN: ordered settlement and the initial rejection matrix passed (8 tests).
5. Invariants RED: property suite failed on missing `replayAccountEvents`; the committed-margin fixture also exposed that its synthetic quantity triggered liquidation, so the fixture was corrected to a financially consistent quantity.
6. Invariants GREEN: funding idempotency, liquidation ordering, limits, cash safety, and replay passed (8 tests).
7. Penalty-cap RED: changing the expected exhausted-equity penalty from `0` to the spec-correct `0.02` failed against the implementation.
8. Penalty-cap GREEN: penalty was capped against positive equity before fee deduction; cash remained floored at zero.
9. Idempotency RED: a close/reopen regression test showed identical position IDs and event keys.
10. Idempotency GREEN: a monotonic `nextPositionSequence` portfolio projection generated fresh deterministic IDs and remained replayable.
11. Audit RED: tests for opening and liquidation financial metadata failed with `metadata` undefined.
12. Audit GREEN: events now expose canonical fee, margin, notional, funding, realized-PnL, penalty, and cash-return details as applicable.

## Verification

- Focused: 3 files, 23 tests passed.
- Full suite: 5 files passed, 1 integration file skipped; 29 tests passed, 1 skipped.
- Typecheck: `tsc --noEmit` passed.
- Lint: `eslint` passed.
- Final full-suite, typecheck, lint, and whitespace checks all exited successfully with the final code present.

## Self-review

- Reviewed all formulas directly against Design §7.
- Verified validation uses pre-order marked account equity and that closing an earlier order affects the next order.
- Verified all money comparisons and arithmetic remain inside Decimal.js; native numbers are used only for integer leverage, array indices, and the monotonic position sequence.
- Verified retry behavior does not duplicate funding and close/reopen does not reuse idempotency keys.
- Verified no framework, network, or database imports occur in the domain layer.

## Concerns

- Snapshot ingestion must guarantee usable positive mark prices before calling this pure core, as required by the tick lifecycle. External schema validation remains outside this task boundary.
- The optional portfolio projection fields (`appliedFundingKeys`, `nextPositionSequence`) must be persisted by the repository transaction that adopts this engine.

## Fix Report — Review Findings

### Changes

- Added defensive two-order enforcement. Every order at index 2 or later receives `ORDER_LIMIT` and cannot mutate the portfolio.
- Canonicalized valid funding timestamps to their UTC-hour ISO bucket before generating position/hour keys. Equivalent offset timestamps deduplicate; invalid timestamps produce `INVALID_FUNDING_HOUR` and do not mutate funding state.
- Made settlement identity explicit through required `{ matchFighterId, tickId }` context.
- Replaced projection-local position IDs with deterministic RFC 4122 version-5 UUIDs derived from fighter, tick, order, sequence, and market identity.
- Namespaced account-event idempotency keys by fighter and tick; funding keys remain position/UTC-hour scoped across tick retries.
- Added canonical liquidation `realizedPnl` and `cumulativeFunding` to accounting results and liquidation event metadata.
- Repaired boundary/invariant fixtures: an accepted exact-zero cash remainder, a reachable 5x liquidation, and replay spanning funding, liquidation, and final settlement.

### RED evidence

Command:

```text
pnpm test tests/unit/accounting.test.ts tests/unit/settlement.test.ts tests/unit/accounting.property.test.ts
```

Observed before implementation:

```text
Test Files  3 failed (3)
Tests       6 failed | 21 passed (27)
```

The failures directly demonstrated:

- third order filled instead of receiving `ORDER_LIMIT`;
- position ID remained `position:0:ETH` instead of a namespaced UUID;
- equivalent funding timestamps retained `10:05` instead of canonical `10:00` and could apply twice;
- invalid funding time had no explicit rejection;
- liquidation result/event lacked `realizedPnl` and `cumulativeFunding`;
- the exact-zero cash acceptance fixture initially exposed other portfolio limits, so it was corrected to a financially reachable pre-order portfolio rather than weakening those limits.

### GREEN evidence

Focused command and output:

```text
pnpm test tests/unit/accounting.test.ts tests/unit/settlement.test.ts tests/unit/accounting.property.test.ts
Test Files  3 passed (3)
Tests       27 passed (27)
```

Final full verification:

```text
pnpm test
Test Files  5 passed | 1 skipped (6)
Tests       33 passed | 1 skipped (34)

pnpm typecheck
tsc --noEmit  # exit 0

pnpm lint
eslint        # exit 0

git diff --check  # exit 0
```

### Fix self-review

- Extra-order rejection happens before market/risk validation and before any state change.
- Funding idempotency is based on canonical UTC hour, not caller spelling or timezone offset.
- UUID generation is deterministic for retries and separates two fighters and two ticks opening identical orders.
- All financial metadata remains canonical decimal strings.
- Replay derives its stored funding key from event metadata and reproduces funding, liquidation, and forced-final-close projections exactly.
- Inputs remain cloned/immutable; the domain has no framework or database dependency.
