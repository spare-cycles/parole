import { z } from "zod";

// Zod schemas for the subset of Slack's payloads this adapter reads. Slack responses are untrusted
// input, so they are parsed rather than cast (the repo bans `as` outside tests). Unknown keys are
// stripped; every field the mapping does not require is optional because Slack omits fields freely.

export const SlackFile = z.object({
  id: z.string(),
  name: z.string().optional(),
  mimetype: z.string().optional(),
  size: z.number().optional(),
  url_private_download: z.string().optional(),
  url_private: z.string().optional(),
});
export type SlackFile = z.infer<typeof SlackFile>;

export const SlackReaction = z.object({
  name: z.string(),
  count: z.number(),
  users: z.array(z.string()).optional(),
});
export type SlackReaction = z.infer<typeof SlackReaction>;

export const SlackMessage = z.object({
  type: z.string().optional(),
  subtype: z.string().optional(),
  ts: z.string(),
  user: z.string().optional(),
  bot_id: z.string().optional(),
  username: z.string().optional(),
  icons: z.record(z.string(), z.string()).optional(),
  text: z.string().optional(),
  thread_ts: z.string().optional(),
  reply_count: z.number().optional(),
  latest_reply: z.string().optional(),
  edited: z.object({ user: z.string().optional(), ts: z.string() }).optional(),
  files: z.array(SlackFile).optional(),
  reactions: z.array(SlackReaction).optional(),
  team: z.string().optional(),
  inviter: z.string().optional(),
  topic: z.string().optional(),
  purpose: z.string().optional(),
  name: z.string().optional(),
  item: z.object({ ts: z.string().optional() }).optional(),
});
export type SlackMessage = z.infer<typeof SlackMessage>;

export const SlackChannel = z.object({
  id: z.string(),
  name: z.string().optional(),
  is_channel: z.boolean().optional(),
  is_group: z.boolean().optional(),
  is_im: z.boolean().optional(),
  is_mpim: z.boolean().optional(),
  is_private: z.boolean().optional(),
  is_archived: z.boolean().optional(),
  is_ext_shared: z.boolean().optional(),
  is_member: z.boolean().optional(),
  created: z.number().optional(),
  creator: z.string().optional(),
  user: z.string().optional(),
  topic: z.object({ value: z.string() }).optional(),
  num_members: z.number().optional(),
  context_team_id: z.string().optional(),
  shared_team_ids: z.array(z.string()).optional(),
});
export type SlackChannel = z.infer<typeof SlackChannel>;

export const SlackUser = z.object({
  id: z.string(),
  team_id: z.string().optional(),
  name: z.string().optional(),
  real_name: z.string().optional(),
  deleted: z.boolean().optional(),
  is_bot: z.boolean().optional(),
  profile: z
    .object({
      display_name: z.string().optional(),
      real_name: z.string().optional(),
      image_192: z.string().optional(),
    })
    .optional(),
});
export type SlackUser = z.infer<typeof SlackUser>;

export const SlackTeam = z.object({
  id: z.string(),
  name: z.string(),
  domain: z.string().optional(),
  icon: z.object({ image_132: z.string().optional() }).optional(),
});
export type SlackTeam = z.infer<typeof SlackTeam>;

export const SlackEmoji = z.record(z.string(), z.string());

const ResponseMetadata = z
  .object({ next_cursor: z.string().optional() })
  .optional();

export const AuthTestResponse = z.object({
  user_id: z.string(),
  team_id: z.string(),
  bot_id: z.string().optional(),
});
export const TeamInfoResponse = z.object({ team: SlackTeam });
export const ConversationsListResponse = z.object({
  channels: z.array(SlackChannel),
  response_metadata: ResponseMetadata,
});
export const ConversationsInfoResponse = z.object({ channel: SlackChannel });
export const ConversationsMembersResponse = z.object({
  members: z.array(z.string()),
  response_metadata: ResponseMetadata,
});
export const ConversationsHistoryResponse = z.object({
  messages: z.array(SlackMessage),
  has_more: z.boolean().optional(),
  response_metadata: ResponseMetadata,
});
export const UsersInfoResponse = z.object({ user: SlackUser });
export const UsersListResponse = z.object({
  members: z.array(SlackUser),
  response_metadata: ResponseMetadata,
});
export const EmojiListResponse = z.object({ emoji: SlackEmoji });
export const ReactionsGetResponse = z.object({
  message: z.object({ reactions: z.array(SlackReaction).optional() }),
});
export const FilesInfoResponse = z.object({ file: SlackFile });
export const AppsConnectionsOpenResponse = z.object({ url: z.string() });

// Socket Mode envelopes (the WebSocket frames), and the Events API payload inside `events_api`.
export const SocketEnvelope = z.object({
  type: z.string(),
  envelope_id: z.string().optional(),
  payload: z.unknown().optional(),
  reason: z.string().optional(),
});
export type SocketEnvelope = z.infer<typeof SocketEnvelope>;

// `event` is parsed by the dispatcher per event type, so here it stays loose.
export const EventsApiPayload = z.object({
  team_id: z.string().optional(),
  context_team_id: z.string().optional(),
  event_id: z.string(),
  event: z.looseObject({ type: z.string() }),
});
export type EventsApiPayload = z.infer<typeof EventsApiPayload>;
