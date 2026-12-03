-- Pickitoo fork: this was 0050_plain_inbox before the fork took upstream 0049 to 0054.
-- A database migrated by 0.10.0-pickitoo.x already has the columns, so every statement is
-- safe to run again.
ALTER TABLE "provider_event_receipts" DROP CONSTRAINT IF EXISTS "provider_event_receipts_provider_check";--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD COLUMN IF NOT EXISTS "plain_processed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD COLUMN IF NOT EXISTS "plain_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD COLUMN IF NOT EXISTS "plain_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD CONSTRAINT "provider_event_receipts_provider_check" CHECK ("provider_event_receipts"."provider" in ('github', 'slack', 'discord', 'linear', 'manual', 'schedule', 'webhook', 'plain'));