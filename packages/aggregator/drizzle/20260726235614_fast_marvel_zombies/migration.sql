ALTER TABLE "messages" RENAME COLUMN "service" TO "platform";--> statement-breakpoint
ALTER INDEX "messages_service_idx" RENAME TO "messages_platform_idx";