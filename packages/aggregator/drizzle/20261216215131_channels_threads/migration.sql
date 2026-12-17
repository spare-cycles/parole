CREATE TABLE "participant_profiles" (
	"participant_id" text,
	"workspace_id" text DEFAULT '',
	"kind" text NOT NULL,
	"display_name" text,
	"avatar_url" text,
	CONSTRAINT "participant_profiles_pkey" PRIMARY KEY("participant_id","workspace_id")
);
--> statement-breakpoint
CREATE TABLE "threads" (
	"id" text PRIMARY KEY,
	"chat_id" text NOT NULL,
	"kind" text,
	"root_message_id" text,
	"title" text,
	"root" jsonb,
	"visibility" text,
	"archive" jsonb,
	"locked" boolean,
	"access" jsonb,
	"created_at" timestamp with time zone,
	"platform_reply_count" integer,
	"last_reply_at" timestamp with time zone,
	CONSTRAINT "threads_kind_check" CHECK ("kind" is null or "kind" in ('reply_chain', 'named')),
	CONSTRAINT "threads_reply_chain_fields_check" CHECK ("kind" is distinct from 'reply_chain' or "root_message_id" is not null),
	CONSTRAINT "threads_named_fields_check" CHECK ("kind" is distinct from 'named' or ("title" is not null and "root" is not null and "visibility" is not null and "archive" is not null and "locked" is not null and "created_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" text PRIMARY KEY,
	"platform" text NOT NULL,
	"name" text NOT NULL,
	"url" text,
	"icon_url" text,
	"removed_reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "messages_chat_id_sent_at_idx";--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "kind" text DEFAULT 'dm' NOT NULL;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "workspace_id" text;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "platform_kind" text;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "topic" text;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "visibility" text;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "archived" boolean;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "member_count" integer;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "category_id" text;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "category_name" text;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "posting" jsonb;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "access" jsonb;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
UPDATE "chats" SET "kind" = CASE WHEN "is_group" THEN 'group' ELSE 'dm' END;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "kind" text DEFAULT 'regular' NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "thread_id" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "also_in_channel" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "edited_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "sender_display_name" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "sender_avatar_url" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "mentions" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "system_action" jsonb;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "chats_workspace_id_idx" ON "chats" ("workspace_id");--> statement-breakpoint
CREATE INDEX "messages_chat_id_sent_at_id_idx" ON "messages" ("chat_id","sent_at","id");--> statement-breakpoint
CREATE INDEX "messages_thread_id_sent_at_id_idx" ON "messages" ("thread_id","sent_at","id");--> statement-breakpoint
CREATE INDEX "threads_chat_id_last_reply_at_idx" ON "threads" ("chat_id","last_reply_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "threads_root_message_id_idx" ON "threads" ("root_message_id");--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id");--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_thread_id_threads_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "threads"("id");--> statement-breakpoint
ALTER TABLE "participant_profiles" ADD CONSTRAINT "participant_profiles_participant_id_participants_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "participants"("id");--> statement-breakpoint
ALTER TABLE "threads" ADD CONSTRAINT "threads_chat_id_chats_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id");--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_kind_check" CHECK ("kind" in ('dm', 'group', 'channel'));--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_channel_fields_check" CHECK ("kind" <> 'channel' or ("workspace_id" is not null and "name" is not null and "platform_kind" is not null and "visibility" is not null and "archived" is not null and "posting" is not null and "access" is not null));--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_non_channel_fields_check" CHECK ("kind" = 'channel' or ("visibility" is null and "archived" is null and "posting" is null and "topic" is null and "member_count" is null and "category_id" is null));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_kind_check" CHECK ("kind" in ('regular', 'system', 'deleted'));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_system_action_check" CHECK (("kind" = 'system') = ("system_action" is not null));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_deleted_at_check" CHECK (("kind" = 'deleted') = ("deleted_at" is not null));