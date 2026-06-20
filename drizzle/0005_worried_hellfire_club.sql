CREATE TABLE "funding_hour_processings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"match_fighter_id" uuid NOT NULL,
	"tick_id" uuid NOT NULL,
	"funding_hour" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "funding_hour_processings" ADD CONSTRAINT "funding_hour_processings_match_fighter_id_match_fighters_id_fk" FOREIGN KEY ("match_fighter_id") REFERENCES "public"."match_fighters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "funding_hour_processings" ADD CONSTRAINT "funding_hour_processings_tick_id_ticks_id_fk" FOREIGN KEY ("tick_id") REFERENCES "public"."ticks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "funding_hour_processings_fighter_hour_unique" ON "funding_hour_processings" USING btree ("match_fighter_id","funding_hour");