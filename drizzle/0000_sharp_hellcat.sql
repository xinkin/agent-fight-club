CREATE TYPE "public"."decision_state" AS ENUM('valid', 'malformed', 'provider_error');--> statement-breakpoint
CREATE TYPE "public"."match_state" AS ENUM('scheduled', 'active', 'completed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."order_state" AS ENUM('filled', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."position_state" AS ENUM('open', 'closed', 'liquidated', 'final_settlement');--> statement-breakpoint
CREATE TYPE "public"."tick_state" AS ENUM('scheduled', 'claimed', 'snapshot_ready', 'decisions_ready', 'completed', 'skipped', 'failed');--> statement-breakpoint
CREATE TABLE "account_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"match_fighter_id" uuid NOT NULL,
	"tick_id" uuid,
	"position_id" uuid,
	"type" text NOT NULL,
	"amount" numeric(30, 12) NOT NULL,
	"balance_after" numeric(30, 12),
	"idempotency_key" text NOT NULL,
	"funding_hour" timestamp with time zone,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tick_id" uuid NOT NULL,
	"match_fighter_id" uuid NOT NULL,
	"state" "decision_state" NOT NULL,
	"raw_output" text,
	"parsed_payload" jsonb,
	"prompt_payload" jsonb NOT NULL,
	"public_reasoning" text,
	"trash_talk" text,
	"latency_ms" integer,
	"provider_metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fighter_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"model" text NOT NULL,
	"personality" text NOT NULL,
	"strategy" text NOT NULL,
	"prompt_version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "match_fighters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"match_id" uuid NOT NULL,
	"fighter_template_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"model" text NOT NULL,
	"personality" text NOT NULL,
	"strategy" text NOT NULL,
	"prompt_version" text NOT NULL,
	"template_snapshot" jsonb NOT NULL,
	"free_cash" numeric(30, 12) NOT NULL,
	"equity" numeric(30, 12) NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "match_markets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"match_id" uuid NOT NULL,
	"market" text NOT NULL,
	"size_decimals" integer,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "matches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"state" "match_state" DEFAULT 'scheduled' NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"starting_capital" numeric(30, 12) DEFAULT '10000' NOT NULL,
	"tick_interval_minutes" integer DEFAULT 30 NOT NULL,
	"ruleset_version" text DEFAULT 'v1' NOT NULL,
	"winner_match_fighter_id" uuid,
	"final_values" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"decision_id" uuid NOT NULL,
	"match_fighter_id" uuid NOT NULL,
	"market" text NOT NULL,
	"action" text NOT NULL,
	"side" text,
	"quantity" numeric(30, 12),
	"requested_leverage" numeric(30, 12),
	"status" "order_state" NOT NULL,
	"rejection_reason" text,
	"position_id" uuid,
	"account_event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "positions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"match_fighter_id" uuid NOT NULL,
	"market" text NOT NULL,
	"side" text NOT NULL,
	"quantity" numeric(30, 12) NOT NULL,
	"entry_price" numeric(30, 12) NOT NULL,
	"initial_margin" numeric(30, 12) NOT NULL,
	"leverage" numeric(30, 12) NOT NULL,
	"accumulated_funding" numeric(30, 12) DEFAULT '0' NOT NULL,
	"realized_pnl" numeric(30, 12) DEFAULT '0' NOT NULL,
	"status" "position_state" DEFAULT 'open' NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ticks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"match_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"scheduled_at" timestamp with time zone NOT NULL,
	"state" "tick_state" DEFAULT 'scheduled' NOT NULL,
	"snapshot" jsonb,
	"claimed_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"error" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account_events" ADD CONSTRAINT "account_events_match_fighter_id_match_fighters_id_fk" FOREIGN KEY ("match_fighter_id") REFERENCES "public"."match_fighters"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_events" ADD CONSTRAINT "account_events_tick_id_ticks_id_fk" FOREIGN KEY ("tick_id") REFERENCES "public"."ticks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_events" ADD CONSTRAINT "account_events_position_id_positions_id_fk" FOREIGN KEY ("position_id") REFERENCES "public"."positions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_tick_id_ticks_id_fk" FOREIGN KEY ("tick_id") REFERENCES "public"."ticks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_match_fighter_id_match_fighters_id_fk" FOREIGN KEY ("match_fighter_id") REFERENCES "public"."match_fighters"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_fighters" ADD CONSTRAINT "match_fighters_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_fighters" ADD CONSTRAINT "match_fighters_fighter_template_id_fighter_templates_id_fk" FOREIGN KEY ("fighter_template_id") REFERENCES "public"."fighter_templates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_markets" ADD CONSTRAINT "match_markets_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "public"."decisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_match_fighter_id_match_fighters_id_fk" FOREIGN KEY ("match_fighter_id") REFERENCES "public"."match_fighters"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_position_id_positions_id_fk" FOREIGN KEY ("position_id") REFERENCES "public"."positions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_account_event_id_account_events_id_fk" FOREIGN KEY ("account_event_id") REFERENCES "public"."account_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "positions" ADD CONSTRAINT "positions_match_fighter_id_match_fighters_id_fk" FOREIGN KEY ("match_fighter_id") REFERENCES "public"."match_fighters"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticks" ADD CONSTRAINT "ticks_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "account_events_idempotency_unique" ON "account_events" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "funding_position_hour_unique" ON "account_events" USING btree ("position_id","funding_hour");--> statement-breakpoint
CREATE UNIQUE INDEX "decisions_tick_fighter_unique" ON "decisions" USING btree ("tick_id","match_fighter_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fighter_templates_slug_unique" ON "fighter_templates" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "match_fighters_match_template_unique" ON "match_fighters" USING btree ("match_id","fighter_template_id");--> statement-breakpoint
CREATE UNIQUE INDEX "match_markets_match_market_unique" ON "match_markets" USING btree ("match_id","market");--> statement-breakpoint
CREATE UNIQUE INDEX "positions_one_open_market_unique" ON "positions" USING btree ("match_fighter_id","market") WHERE "positions"."status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "ticks_match_sequence_unique" ON "ticks" USING btree ("match_id","sequence");