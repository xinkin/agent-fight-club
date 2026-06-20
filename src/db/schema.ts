import { sql } from "drizzle-orm";
import {
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const money = (name: string) => numeric(name, { precision: 30, scale: 12 });
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

export const matchState = pgEnum("match_state", ["scheduled", "active", "completed", "failed"]);
export const tickState = pgEnum("tick_state", [
  "scheduled",
  "claimed",
  "snapshot_ready",
  "decisions_ready",
  "completed",
  "skipped",
  "failed",
]);
export const decisionState = pgEnum("decision_state", ["valid", "malformed", "provider_error"]);
export const orderState = pgEnum("order_state", ["filled", "rejected"]);
export const positionState = pgEnum("position_state", ["open", "closed", "liquidated", "final_settlement"]);

export const fighterTemplates = pgTable(
  "fighter_templates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    model: text("model").notNull(),
    personality: text("personality").notNull(),
    strategy: text("strategy").notNull(),
    promptVersion: text("prompt_version").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [uniqueIndex("fighter_templates_slug_unique").on(table.slug)],
);

export const matches = pgTable(
  "matches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    state: matchState("state").notNull().default("scheduled"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    startingCapital: money("starting_capital").notNull().default("1000"),
    tickIntervalMinutes: integer("tick_interval_minutes").notNull().default(30),
    rulesetVersion: text("ruleset_version").notNull().default("v1"),
    winnerMatchFighterId: uuid("winner_match_fighter_id"),
    finalValues: jsonb("final_values"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("matches_one_active_v1_unique")
      .on(table.rulesetVersion)
      .where(sql`${table.rulesetVersion} = 'v1' AND ${table.state} IN ('scheduled', 'active')`),
  ],
);

export const matchFighters = pgTable(
  "match_fighters",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    matchId: uuid("match_id").notNull().references(() => matches.id, { onDelete: "cascade" }),
    fighterTemplateId: uuid("fighter_template_id").notNull().references(() => fighterTemplates.id),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    model: text("model").notNull(),
    personality: text("personality").notNull(),
    strategy: text("strategy").notNull(),
    promptVersion: text("prompt_version").notNull(),
    templateSnapshot: jsonb("template_snapshot").notNull(),
    freeCash: money("free_cash").notNull(),
    equity: money("equity").notNull(),
    status: text("status").notNull().default("active"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [uniqueIndex("match_fighters_match_template_unique").on(table.matchId, table.fighterTemplateId)],
);

export const matchMarkets = pgTable(
  "match_markets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    matchId: uuid("match_id").notNull().references(() => matches.id, { onDelete: "cascade" }),
    market: text("market").notNull(),
    sizeDecimals: integer("size_decimals").notNull(),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex("match_markets_match_market_unique").on(table.matchId, table.market)],
);

export const ticks = pgTable(
  "ticks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    matchId: uuid("match_id").notNull().references(() => matches.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }).notNull(),
    state: tickState("state").notNull().default("scheduled"),
    snapshot: jsonb("snapshot"),
    decisionContext: jsonb("decision_context"),
    claimToken: uuid("claim_token"),
    claimGeneration: integer("claim_generation").notNull().default(0),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    error: jsonb("error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [uniqueIndex("ticks_match_sequence_unique").on(table.matchId, table.sequence)],
);

export const fundingHourProcessings = pgTable(
  "funding_hour_processings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    matchFighterId: uuid("match_fighter_id").notNull().references(() => matchFighters.id, { onDelete: "cascade" }),
    tickId: uuid("tick_id").notNull().references(() => ticks.id, { onDelete: "cascade" }),
    fundingHour: timestamp("funding_hour", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("funding_hour_processings_fighter_hour_unique").on(table.matchFighterId, table.fundingHour),
  ],
);

export const decisions = pgTable(
  "decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tickId: uuid("tick_id").notNull().references(() => ticks.id, { onDelete: "cascade" }),
    matchFighterId: uuid("match_fighter_id").notNull().references(() => matchFighters.id),
    state: decisionState("state").notNull(),
    rawOutput: text("raw_output"),
    parsedPayload: jsonb("parsed_payload"),
    promptPayload: jsonb("prompt_payload").notNull(),
    publicReasoning: text("public_reasoning"),
    trashTalk: text("trash_talk"),
    latencyMs: integer("latency_ms"),
    providerMetadata: jsonb("provider_metadata"),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex("decisions_tick_fighter_unique").on(table.tickId, table.matchFighterId)],
);

export const positions = pgTable(
  "positions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    matchFighterId: uuid("match_fighter_id").notNull().references(() => matchFighters.id),
    market: text("market").notNull(),
    side: text("side").notNull(),
    quantity: money("quantity").notNull(),
    entryPrice: money("entry_price").notNull(),
    initialMargin: money("initial_margin").notNull(),
    leverage: money("leverage").notNull(),
    accumulatedFunding: money("accumulated_funding").notNull().default("0"),
    realizedPnl: money("realized_pnl").notNull().default("0"),
    status: positionState("status").notNull().default("open"),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("positions_one_open_market_unique")
      .on(table.matchFighterId, table.market)
      .where(sql`${table.status} = 'open'`),
  ],
);

export const accountEvents = pgTable(
  "account_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    matchFighterId: uuid("match_fighter_id").notNull().references(() => matchFighters.id),
    tickId: uuid("tick_id").references(() => ticks.id),
    positionId: uuid("position_id").references(() => positions.id),
    type: text("type").notNull(),
    amount: money("amount").notNull(),
    balanceAfter: money("balance_after"),
    idempotencyKey: text("idempotency_key").notNull(),
    fundingHour: timestamp("funding_hour", { withTimezone: true }),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("account_events_idempotency_unique").on(table.idempotencyKey),
    uniqueIndex("funding_position_hour_unique").on(table.positionId, table.fundingHour),
  ],
);

export const fighterEquityCheckpoints = pgTable(
  "fighter_equity_checkpoints",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    matchFighterId: uuid("match_fighter_id").notNull().references(() => matchFighters.id, { onDelete: "cascade" }),
    tickId: uuid("tick_id").notNull().references(() => ticks.id, { onDelete: "cascade" }),
    equity: money("equity").notNull(),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex("fighter_equity_checkpoints_fighter_tick_unique").on(table.matchFighterId, table.tickId)],
);

export const orders = pgTable("orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  decisionId: uuid("decision_id").notNull().references(() => decisions.id, { onDelete: "cascade" }),
  matchFighterId: uuid("match_fighter_id").notNull().references(() => matchFighters.id),
  orderIndex: integer("order_index").notNull(),
  market: text("market").notNull(),
  action: text("action").notNull(),
  side: text("side"),
  quantity: money("quantity"),
  requestedMargin: money("requested_margin"),
  requestedLeverage: money("requested_leverage"),
  status: orderState("status").notNull(),
  rejectionReason: text("rejection_reason"),
  positionId: uuid("position_id").references(() => positions.id),
  accountEventId: uuid("account_event_id").references(() => accountEvents.id),
  createdAt: createdAt(),
}, (table) => [uniqueIndex("orders_decision_order_index_unique").on(table.decisionId, table.orderIndex)]);

export type Tick = typeof ticks.$inferSelect;
export type Match = typeof matches.$inferSelect;
