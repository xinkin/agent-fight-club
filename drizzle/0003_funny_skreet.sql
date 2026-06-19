CREATE TABLE "fighter_equity_checkpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"match_fighter_id" uuid NOT NULL,
	"tick_id" uuid NOT NULL,
	"equity" numeric(30, 12) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fighter_equity_checkpoints" ADD CONSTRAINT "fighter_equity_checkpoints_match_fighter_id_match_fighters_id_fk" FOREIGN KEY ("match_fighter_id") REFERENCES "public"."match_fighters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fighter_equity_checkpoints" ADD CONSTRAINT "fighter_equity_checkpoints_tick_id_ticks_id_fk" FOREIGN KEY ("tick_id") REFERENCES "public"."ticks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "fighter_equity_checkpoints_fighter_tick_unique" ON "fighter_equity_checkpoints" USING btree ("match_fighter_id","tick_id");