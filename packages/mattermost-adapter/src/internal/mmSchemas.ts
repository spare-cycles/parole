import { z } from "zod";

/**
 * Zod schemas for the slice of the Mattermost API v4 this adapter reads. Field names are the
 * server's (`server/public/model/*.go` JSON tags). Every field the adapter does not use is left out
 * (zod strips it), and every field a server may omit is `.default()`ed so one absent key never
 * rejects a whole payload.
 */

export const MmUser = z.object({
  id: z.string(),
  username: z.string(),
  nickname: z.string().default(""),
  first_name: z.string().default(""),
  last_name: z.string().default(""),
  is_bot: z.boolean().default(false),
  delete_at: z.number().default(0),
});
export type MmUser = z.infer<typeof MmUser>;

export const MmTeam = z.object({
  id: z.string(),
  name: z.string(),
  display_name: z.string(),
  delete_at: z.number().default(0),
});
export type MmTeam = z.infer<typeof MmTeam>;

export const MmChannelType = z.enum(["O", "P", "D", "G"]);
export type MmChannelType = z.infer<typeof MmChannelType>;

export const MmChannel = z.object({
  id: z.string(),
  // "" for D and G channels.
  team_id: z.string().default(""),
  type: MmChannelType,
  display_name: z.string().default(""),
  // For a D channel `<uid>__<uid>`.
  name: z.string().default(""),
  header: z.string().default(""),
  delete_at: z.number().default(0),
  last_post_at: z.number().default(0),
});
export type MmChannel = z.infer<typeof MmChannel>;

export const MmReaction = z.object({
  user_id: z.string(),
  post_id: z.string(),
  emoji_name: z.string(),
  create_at: z.number().default(0),
  channel_id: z.string().optional(),
});
export type MmReaction = z.infer<typeof MmReaction>;

export const MmFileInfo = z.object({
  id: z.string(),
  name: z.string(),
  mime_type: z.string().default("application/octet-stream"),
  size: z.number().default(0),
});
export type MmFileInfo = z.infer<typeof MmFileInfo>;

export const MmPost = z.object({
  id: z.string(),
  create_at: z.number(),
  update_at: z.number().default(0),
  edit_at: z.number().default(0),
  delete_at: z.number().default(0),
  user_id: z.string(),
  channel_id: z.string(),
  root_id: z.string().default(""),
  // Set on the history rows the server inserts when a post is edited (`PostStore.Update`): those
  // carry `delete_at > 0` but are NOT deletions, and leak into `posts?since=` (spec §7.2).
  original_id: z.string().default(""),
  message: z.string().default(""),
  type: z.string().default(""),
  props: z.record(z.string(), z.unknown()).default({}),
  file_ids: z.array(z.string()).default([]),
  reply_count: z.number().optional(),
  last_reply_at: z.number().optional(),
  metadata: z
    .object({
      reactions: z.array(MmReaction).default([]),
      files: z.array(MmFileInfo).default([]),
    })
    .default({ reactions: [], files: [] }),
});
export type MmPost = z.infer<typeof MmPost>;

export const MmPostList = z.object({
  order: z.array(z.string()).default([]),
  posts: z.record(z.string(), MmPost).default({}),
});
export type MmPostList = z.infer<typeof MmPostList>;

export const MmChannelMember = z.object({
  channel_id: z.string(),
  roles: z.string().default(""),
});
export type MmChannelMember = z.infer<typeof MmChannelMember>;

export const MmRole = z.object({
  name: z.string(),
  permissions: z.array(z.string()).default([]),
});
export type MmRole = z.infer<typeof MmRole>;

// --- WebSocket `data` payloads. `post`, `channel`, `team`, `reaction` arrive as JSON strings. ---

function jsonString<S extends z.ZodType>(schema: S) {
  return z.string().transform((raw, ctx): z.output<S> => {
    const parsed = schema.safeParse(safeJson(raw));
    if (!parsed.success) {
      ctx.addIssue({
        code: "custom",
        message: `bad embedded JSON: ${parsed.error.message}`,
      });
      return z.NEVER;
    }
    return parsed.data;
  });
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export const WsPostedData = z.object({
  post: jsonString(MmPost),
  channel_type: MmChannelType.optional(),
  team_id: z.string().default(""),
});
export const WsPostData = z.object({ post: jsonString(MmPost) });
export const WsReactionData = z.object({ reaction: jsonString(MmReaction) });
export const WsChannelData = z.object({ channel: jsonString(MmChannel) });
export const WsTeamData = z.object({ team: jsonString(MmTeam) });
export const WsChannelIdData = z.object({
  channel_id: z.string(),
  delete_at: z.number().optional(),
});
export const WsUserIdData = z.object({
  user_id: z.string(),
  channel_id: z.string().optional(),
  team_id: z.string().optional(),
});
export const WsTypingData = z.object({
  user_id: z.string(),
  parent_id: z.string().default(""),
});
export const WsStatusData = z.object({
  user_id: z.string(),
  status: z.string(),
});
export const WsUserUpdatedData = z.object({ user: MmUser });
