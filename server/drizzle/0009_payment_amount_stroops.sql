ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "amount_stroops" bigint;--> statement-breakpoint
UPDATE "payments"
SET "amount_stroops" = ROUND(CAST(TRIM("amount") AS numeric(38, 7)) * 10000000)::bigint
WHERE "amount_stroops" IS NULL AND TRIM("amount") ~ '^\d+(\.\d{1,7})?$';--> statement-breakpoint
UPDATE "payments"
SET "amount_stroops" = 0
WHERE "amount_stroops" IS NULL;--> statement-breakpoint
ALTER TABLE "payments" ALTER COLUMN "amount_stroops" SET NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_payments_resource_recipient" ON "payments" ("resource_id", "recipient_address");
