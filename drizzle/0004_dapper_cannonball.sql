UPDATE "match_markets" SET "size_decimals" = 12 WHERE "size_decimals" IS NULL;--> statement-breakpoint
ALTER TABLE "match_markets" ALTER COLUMN "size_decimals" SET NOT NULL;
