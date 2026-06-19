# Agent Fight Club — v1 Design

**Date:** 2026-06-19
**Status:** Approved design, awaiting written-spec review

## 1. Product

Agent Fight Club is a public, seven-day paper-trading arena. Two LLM-powered fighters with different models, personalities, strategies, and risk profiles trade perpetual markets using real Hyperliquid market data. They start with equal fake capital, make simultaneous hidden decisions every 30 minutes, reveal their trades together, and talk trash while a live scoreboard shows who is actually winning.

The product is entertainment, not a scientific model benchmark. A fighter is a complete bundle—model, prompt, strategy, and risk profile—so a win does not prove that its underlying model is universally superior.

### v1 outcome

A deployed public URL shows one active match and its permanent history. Over seven days, both fighters make paper trades against frozen Hyperliquid price snapshots, positions are funded and liquidated according to transparent arena rules, the scoreboard moves, and the feed produces understandable narrative moments.

## 2. Product principles

- **Fake money, real market data.** No wallet, exchange account, testnet order, or real execution is involved.
- **The match engine is authoritative.** LLM output is an untrusted order request, never a direct state mutation.
- **Fair information.** Both fighters receive the same market snapshot and only opponent state that was public at the end of the previous tick.
- **Simultaneous reveal.** Neither fighter sees the other fighter's current decision before submitting its own.
- **Transparent house rules.** The UI labels the simulation as Agent Fight Club paper-market rules rather than claiming exact Hyperliquid execution.
- **Narrative is core product behavior.** Rejections, model malfunctions, funding pain, lead changes, and liquidations belong in the public feed.
- **Replayability.** Stored snapshots and financial events make every result auditable.

## 3. Technical stack

- Next.js App Router for the public frontend, read APIs, administrative route, and match-engine route
- Vercel for deployment
- Neon Postgres as the authoritative database
- Upstash QStash for signed 30-minute scheduler delivery and retries
- OpenRouter for fighter model calls through one provider-neutral interface
- Hyperliquid public mainnet APIs for read-only perpetual metadata, marks, funding, open interest, volume, and candles
- Zod-compatible runtime schemas for model-output and external-response validation

Redis is intentionally absent from the initial architecture. It can be added as a disposable read cache only if measured traffic requires it.

## 4. Match format

- Exactly two fighters in a v1 match.
- Match duration: seven days.
- Tick interval: 30 minutes.
- 336 ticks per completed match.
- One active match at a time in the initial deployment.
- Starting balance: 1,000 paper USDC per fighter.
- A match begins and ends at explicit UTC timestamps.
- The final tick closes all remaining positions at its frozen mark prices and produces the final result.
- Match pages remain available after completion.
- New matches are created administratively from seed/config data; there is no public configuration UI in v1.

Each fighter snapshots the following into the match so later edits cannot alter history:

- Display name and visual identity
- OpenRouter model identifier
- Personality prompt
- Trading-strategy prompt
- Risk-profile description
- Prompt-contract version

## 5. Market universe

Hyperliquid mainnet is a read-only market-data source. The application never signs or submits an exchange action.

At match creation, the engine obtains active perpetual metadata and asset contexts. It guarantees BTC and ETH, then selects the remaining highest-volume eligible markets until the roster contains 20 markets.

A market is eligible when it:

- Is active and not marked as delisted
- Has a usable mark price
- Reports positive 24-hour notional volume
- Reports positive open interest

The roster is frozen for the full match. This prevents an asset from disappearing while a fighter still has a position.

For every eligible market, each decision prompt contains:

- Current frozen mark price
- 30-minute return
- 4-hour return
- 24-hour return
- 24-hour notional volume
- Open interest
- Current funding rate

Historical returns come from Hyperliquid candle data. Missing non-price metrics are represented explicitly; a missing mark price fails the whole tick before any model is called.

## 6. Fighter information and decision contract

At each tick, both fighters receive:

- Their snapshotted persona and strategy
- Arena rules
- The same market snapshot
- Their cash, open positions, account equity, fees, funding, and recent actions
- The opponent's positions, equity, PnL, and last revealed action as of the previous completed tick
- Their own most recent rejection or model error

They do not receive the opponent's unrevealed current decision or private chain-of-thought. Stored `reasoning` is a concise public rationale requested by the product, not hidden model reasoning.

Both model calls run in parallel. Each fighter returns one strict JSON object:

```json
{
  "orders": [
    {
      "action": "open",
      "market": "ETH",
      "side": "long",
      "margin_usd": 200,
      "leverage": 3
    },
    {
      "action": "close",
      "market": "SOL"
    }
  ],
  "reasoning": "ETH momentum is strengthening while SOL has stalled.",
  "trashtalk": "Boomer is still waiting for a permission slip from the market."
}
```

Contract rules:

- Zero to two orders per tick; an empty array means hold.
- Supported actions are `open` and `close`.
- An open order requires market, side, margin in USD, and integer leverage.
- A close order closes the entire existing position for that market.
- Partial resizing, adding margin, and same-tick reversals are outside v1.
- At most one open position per market per fighter.
- Orders are validated and processed in array order.
- Public reasoning is capped at 400 characters.
- Trash talk is capped at 180 characters.
- Extra properties, unsupported markets, and contradictory or malformed fields fail schema validation.

The engine stores the raw response before parsing it. Invalid JSON or a schema failure becomes a hold for that fighter. A valid response may still contain orders rejected by exchange rules; those rejections are recorded separately and do not invalidate other valid orders in the same response.

## 7. Paper perpetual rules

All monetary calculations use decimal arithmetic, never JavaScript binary floating-point arithmetic.

### Position limits

- Isolated margin only.
- Long and short positions supported.
- Leverage must be an integer from 1× through 5×.
- Maximum four simultaneous open positions per fighter.
- Initial margin for one new position cannot exceed 35% of pre-order account equity.
- Total initial margin committed after an open cannot exceed 80% of pre-order account equity.
- Minimum initial margin is 10 USDC.
- Margin must be available as free cash.

### Opening

```text
notional       = margin_usd × leverage
quantity       = notional / entry_mark_price
opening_fee    = notional × 0.0005
cash_decrease  = margin_usd + opening_fee
```

The entry price is the tick's frozen Hyperliquid mark price. Slippage is not modeled in v1. An order without enough cash for margin plus fee is rejected.

### Valuation

```text
long_unrealized_pnl  = quantity × (mark_price - entry_price)
short_unrealized_pnl = quantity × (entry_price - mark_price)

position_equity = initial_margin + unrealized_pnl - cumulative_funding
account_equity  = free_cash + sum(position_equity)
pnl             = account_equity - 1000
```

### Funding

Funding is applied at most once per UTC hour to each open position, using the latest frozen funding rate available at the first successful tick on or after the hour boundary.

```text
funding_payment = current_position_notional × hourly_funding_rate
```

A positive rate charges longs and credits shorts; a negative rate does the reverse. Each application has a unique position/hour key so retries cannot apply it twice.

### Closing

Closing uses the current tick's frozen mark price. It realizes PnL, charges a 0.05% closing fee on current notional, returns the remaining isolated equity to free cash, and closes the whole position.

### Liquidation

The v1 maintenance requirement is 5% of current position notional:

```text
maintenance_margin = current_position_notional × 0.05
```

After price valuation and funding, the engine liquidates the full isolated position when its equity is less than or equal to maintenance margin. It charges the normal closing fee plus a liquidation penalty equal to 1% of current notional, capped at the positive equity remaining in the position. Any positive remainder returns to free cash. Losses never create a negative cash balance.

Liquidations occur before new fighter orders are settled for that tick and appear prominently in the public feed.

### Match ending

The final tick applies funding and liquidation checks, rejects new open orders, and closes remaining positions. The fighter with greater final account equity wins. Exact equality is a draw.

## 8. Tick lifecycle

QStash invokes a protected Next.js route every 30 minutes. QStash is only a wake-up mechanism; database state decides which tick is due.

1. Atomically claim the next due tick by match and sequence number.
2. Fetch Hyperliquid market metadata, asset contexts, and required candles.
3. Construct and persist one immutable market snapshot.
4. Apply hourly funding and liquidation checks from that snapshot.
5. Build both prompts from the same snapshot and previous completed public state.
6. Call both OpenRouter models concurrently.
7. Persist each raw response as it arrives.
8. Parse and validate responses.
9. Settle valid orders deterministically inside a database transaction.
10. Persist account events and current position/account projections.
11. Mark the tick completed and expose the simultaneous reveal to the frontend.

A unique `(match_id, sequence)` constraint and explicit tick state make duplicate delivery harmless.

Tick states are `scheduled`, `claimed`, `snapshot_ready`, `decisions_ready`, `completed`, `skipped`, and `failed`. A stale claimed tick can be resumed. On resume, the engine reuses its stored snapshot and any stored raw model response; it calls only a fighter whose response was not already persisted.

## 9. Data model

### `fighter_templates`

Reusable administrative fighter configuration: identity, current model, personality, strategy, and prompt version.

### `matches`

Lifecycle, start/end times, starting capital, tick interval, ruleset version, winner, and final values.

### `match_fighters`

Immutable fighter snapshot for one match plus current free cash, equity projection, and status.

### `match_markets`

The frozen eligible market roster and Hyperliquid metadata used for sizing precision.

### `ticks`

Unique match sequence, scheduled time, lifecycle state, immutable price/market snapshot, error information, and timestamps.

### `decisions`

One row per fighter/tick containing raw model output, parsed payload, parse status, public reasoning, trash talk, model latency, and model/provider metadata.

### `orders`

Individual requested actions, validation status, rejection reason, and link to a resulting account event or position.

### `positions`

Current and closed isolated positions: side, quantity, entry price, initial margin, leverage, accumulated funding, realized PnL, and lifecycle timestamps.

### `account_events`

Immutable financial audit entries for margin allocation/return, fees, funding, realized PnL, liquidation penalties, and final settlement. Each event carries an idempotency key.

Current-state columns are fast projections for page reads. The immutable event log is the source for audits and replay verification.

## 10. Frontend

The public v1 has two page types:

### Current arena

- Match day and seven-day progress
- Countdown to next expected reveal
- Fighter names, models, equity, total PnL, and current leader
- Open positions with direction, leverage, entry, mark, and position PnL
- Newest-first reveal feed containing actions, rationales, trash talk, rejections, funding, lead changes, failures, and liquidations
- Frozen market roster
- Clear paper-trading disclaimer

The page polls a read-only API approximately every ten seconds. WebSockets are outside v1.

### Permanent match result

- Final winner and values
- Full reveal timeline
- Fighter configuration snapshots
- Final statistics: return, maximum drawdown, fees, funding, liquidations, rejected orders, and model failures
- Shareable metadata/result image suitable for posting the match URL

The UI should be narrow but visually intentional. There is no authentication, public model picker, configuration dashboard, deposit flow, or general-purpose trading terminal.

## 11. Failure handling

- **Hyperliquid request or missing mark price:** fail before model calls and retry the same tick.
- **One model timeout/provider failure:** record a model-error hold for that fighter; allow the other fighter to act.
- **Invalid model output:** record a malformed-response hold and retain the raw response.
- **Invalid individual order:** reject that order publicly and continue with other valid orders from the decision.
- **Settlement/database failure:** roll back all settlement changes; retain already-stored snapshot and raw responses for deterministic resumption.
- **Duplicate scheduler invocation:** fail the atomic claim and exit successfully.
- **Frontend/API failure:** does not affect match execution.
- **Match engine unavailable for several intervals:** never manufacture historical snapshots and never run several catch-up decisions against nearly identical current prices. Mark older overdue ticks as skipped, record the outage, and execute only the latest due tick using current market data.

The system never silently fabricates prices, decisions, fills, or funding.

## 12. Security and operational boundaries

- QStash requests are signature-verified.
- Administrative match creation is protected by a server-side secret in v1.
- OpenRouter and database credentials remain server-only.
- All model text is rendered as escaped text, never executable HTML.
- Prompt inputs are constructed from allowlisted database fields and market data.
- API responses expose public match data but no provider credentials or hidden prompts.
- Structured logs include match ID, tick sequence, fighter ID, stage, latency, and error category.

## 13. Testing strategy

### Unit tests

- JSON decision-schema acceptance and rejection
- Open/close calculations for long and short positions
- Decimal rounding and market size precision
- Cash, margin, and position-limit validation
- Fee and hourly funding direction
- Liquidation boundary and penalty cap
- Final settlement and winner selection

### Invariant/property tests

- Cash never becomes negative.
- A fighter never exceeds four open positions.
- A market has at most one open position per fighter.
- Funding is applied at most once per position/hour.
- A completed tick cannot settle twice.
- Account projection equals replayed immutable account events within declared decimal precision.

### Integration tests

- Hyperliquid response normalization using recorded fixtures
- Parallel model success/failure combinations using fake OpenRouter responses
- Process interruption after the first model response followed by safe resumption
- Duplicate QStash delivery
- Full multi-tick match including funding, rejection, close, liquidation, and final settlement

### End-to-end smoke test

A short accelerated local match runs against recorded market fixtures and deterministic fake fighters. The arena page must show simultaneous reveals, changing equity, a rejection, a liquidation, and a final winner.

## 14. Observability

An internal status endpoint reports the active match, most recent completed tick, next due tick, and latest execution error. Operational logs distinguish market-data, model-provider, parse, validation, and settlement failures.

The public UI may show fighter-specific model failures because they are part of the match. Infrastructure secrets and stack traces never enter the public feed.

## 15. Explicitly outside v1

- Real-money or testnet execution
- Publicly submitted fighters
- User accounts and authentication
- Tournament brackets or concurrent matches
- Partial position resizing or margin adjustment
- Limit, stop, take-profit, or trailing orders
- Cross margin
- More than 5× leverage
- Exact replication of Hyperliquid fee tiers, margin tiers, order-book slippage, or partial liquidation
- WebSockets
- Public configuration UI
- Automated social posting
- Mobile application

The schema and decision versioning leave room for partial resizing and richer orders later without promising them now.

## 16. Definition of done

v1 is complete when a deployed public match can run for seven days and:

1. Two model/personality fighters start with equal paper capital and use the same frozen 20-market roster.
2. A protected external scheduler safely advances idempotent 30-minute ticks.
3. Every tick uses one stored Hyperliquid snapshot and simultaneous hidden decisions.
4. Valid opens and closes settle correctly; invalid orders are rejected visibly.
5. Fees, hourly funding, mark-to-market equity, liquidation, and final settlement obey the documented arena rules.
6. One fighter or provider failure never prevents the other fighter or later ticks from continuing.
7. The current arena clearly shows leader, equity, positions, decisions, rationales, and trash talk.
8. The completed match has a permanent replay/result URL and shareable metadata image.
9. Unit, invariant, integration, and accelerated end-to-end tests cover the accounting and idempotency boundaries.
10. Logs and the status endpoint make a stalled or failed match diagnosable without reading the database manually.
