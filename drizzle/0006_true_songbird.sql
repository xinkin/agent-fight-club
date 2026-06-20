ALTER TABLE "orders" ADD COLUMN "order_index" integer;--> statement-breakpoint
WITH "ranked_orders" AS (
	SELECT "id", row_number() OVER (PARTITION BY "decision_id" ORDER BY "created_at", "id") - 1 AS "order_index"
	FROM "orders"
)
UPDATE "orders"
SET "order_index" = "ranked_orders"."order_index"
FROM "ranked_orders"
WHERE "orders"."id" = "ranked_orders"."id";--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "order_index" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "requested_margin" numeric(30, 12);--> statement-breakpoint
CREATE UNIQUE INDEX "orders_decision_order_index_unique" ON "orders" USING btree ("decision_id","order_index");
