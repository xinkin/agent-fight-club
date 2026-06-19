ALTER TABLE "ticks" ADD COLUMN "decision_context" jsonb;--> statement-breakpoint
ALTER TABLE "ticks" ADD COLUMN "claim_token" uuid;--> statement-breakpoint
ALTER TABLE "ticks" ADD COLUMN "claim_generation" integer DEFAULT 0 NOT NULL;