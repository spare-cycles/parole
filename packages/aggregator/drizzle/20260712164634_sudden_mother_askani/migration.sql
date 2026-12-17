CREATE TABLE "attachments" (
	"id" text PRIMARY KEY,
	"message_id" text NOT NULL,
	"filename" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" bigint,
	"s3_key" text,
	"s3_uploaded_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "chat_participants" (
	"chat_id" text,
	"participant_id" text,
	CONSTRAINT "chat_participants_pkey" PRIMARY KEY("chat_id","participant_id")
);
--> statement-breakpoint
CREATE TABLE "chats" (
	"id" text PRIMARY KEY,
	"name" text,
	"is_group" boolean NOT NULL,
	"last_message_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" text PRIMARY KEY,
	"chat_id" text NOT NULL,
	"sender_id" text NOT NULL,
	"text" text NOT NULL,
	"reply_to_id" text,
	"sent_at" timestamp with time zone NOT NULL,
	"service" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "participants" (
	"id" text PRIMARY KEY,
	"display_name" text
);
--> statement-breakpoint
CREATE TABLE "reactions" (
	"message_id" text,
	"participant_id" text,
	"reaction" text,
	"reacted_at" timestamp with time zone NOT NULL,
	CONSTRAINT "reactions_pkey" PRIMARY KEY("message_id","participant_id","reaction")
);
--> statement-breakpoint
CREATE TABLE "receipts" (
	"message_id" text,
	"participant_id" text,
	"kind" text,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "receipts_pkey" PRIMARY KEY("message_id","participant_id","kind"),
	CONSTRAINT "receipts_kind_check" CHECK ("kind" in ('delivered', 'read'))
);
--> statement-breakpoint
CREATE INDEX "messages_chat_id_sent_at_idx" ON "messages" ("chat_id","sent_at");--> statement-breakpoint
CREATE INDEX "messages_service_idx" ON "messages" ("service");--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_message_id_messages_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id");--> statement-breakpoint
ALTER TABLE "chat_participants" ADD CONSTRAINT "chat_participants_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id");--> statement-breakpoint
ALTER TABLE "chat_participants" ADD CONSTRAINT "chat_participants_participant_id_participants_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "participants"("id");--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id");--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_sender_id_participants_id_fkey" FOREIGN KEY ("sender_id") REFERENCES "participants"("id");--> statement-breakpoint
ALTER TABLE "reactions" ADD CONSTRAINT "reactions_message_id_messages_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id");--> statement-breakpoint
ALTER TABLE "reactions" ADD CONSTRAINT "reactions_participant_id_participants_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "participants"("id");--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_message_id_messages_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id");--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_participant_id_participants_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "participants"("id");