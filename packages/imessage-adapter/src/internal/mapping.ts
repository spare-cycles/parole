import { basename } from "node:path";
import {
  type Attachment,
  type AttachmentId,
  type Chat,
  type GroupChangeType,
  type Message,
  makeChatId,
  makeMessageId,
  makeParticipantId,
} from "@parole/standard";
import {
  appleTimeToDate,
  type RawAttachmentRow,
  type RawChatRow,
  type RawMessageRow,
} from "./database.js";

const SELF_HANDLE_SENTINEL = "self";
const UNKNOWN_HANDLE_SENTINEL = "unknown";

export function mapRowToMessage(
  row: RawMessageRow,
  attachments: Attachment[] = [],
): Message {
  const senderNativeId = row.isFromMe
    ? SELF_HANDLE_SENTINEL
    : (row.senderHandle ?? UNKNOWN_HANDLE_SENTINEL);
  return {
    kind: "regular",
    mentions: [],
    id: makeMessageId("imessage", row.guid),
    chatId: makeChatId("imessage", String(row.chatId)),
    senderId: makeParticipantId("imessage", "handle", senderNativeId),
    text: row.text ?? "",
    attachments,
    replyToId: row.threadOriginatorGuid
      ? makeMessageId("imessage", row.threadOriginatorGuid)
      : undefined,
    sentAt: appleTimeToDate(row.date).toISOString(),
    platform: "imessage",
  };
}

export function mapChatRow(
  row: RawChatRow,
  participantIds: Chat["participantIds"],
): Chat {
  const id = makeChatId("imessage", String(row.rowid));
  const name = row.displayName ?? undefined;
  // Derived from chat_handle_join, NOT from a chat.style/room_name column: the upstream reference
  // (imessage-exporter) reads neither, and determines membership purely from the handle-join
  // table. RawChatRow.isGroup is a hardcoded 0 in queryChats() and is now vestigial.
  return participantIds.length > 1
    ? { kind: "group", isGroup: true, id, name, participantIds }
    : { kind: "dm", isGroup: false, id, name, participantIds };
}

const UNKNOWN_ATTACHMENT_FILENAME = "unknown";
const DEFAULT_ATTACHMENT_MIME_TYPE = "application/octet-stream";

export function mapAttachmentRow(
  row: RawAttachmentRow,
  id: AttachmentId,
): Attachment {
  return {
    id,
    filename: row.filename
      ? basename(row.filename)
      : UNKNOWN_ATTACHMENT_FILENAME,
    mimeType: row.mimeType ?? DEFAULT_ATTACHMENT_MIME_TYPE,
    sizeBytes: row.totalBytes ?? undefined,
  };
}

const TAPBACK_OFFSET_LOVE = 0;
const TAPBACK_OFFSET_LIKE = 1;
const TAPBACK_OFFSET_DISLIKE = 2;
const TAPBACK_OFFSET_LAUGH = 3;
const TAPBACK_OFFSET_EMPHASIZE = 4;
const TAPBACK_OFFSET_QUESTION = 5;

function tapbackNameForOffset(offset: number): string | null {
  switch (offset) {
    case TAPBACK_OFFSET_LOVE:
      return "love";
    case TAPBACK_OFFSET_LIKE:
      return "like";
    case TAPBACK_OFFSET_DISLIKE:
      return "dislike";
    case TAPBACK_OFFSET_LAUGH:
      return "laugh";
    case TAPBACK_OFFSET_EMPHASIZE:
      return "emphasize";
    case TAPBACK_OFFSET_QUESTION:
      return "question";
    default:
      return null;
  }
}

const TAPBACK_ADD_MIN = 2000;
const TAPBACK_ADD_MAX = 2005;
const TAPBACK_ADD_EMOJI = 2006;
const TAPBACK_REMOVE_MIN = 3000;
const TAPBACK_REMOVE_MAX = 3005;
const TAPBACK_REMOVE_EMOJI = 3006;

export interface ReactionClassification {
  kind: "add" | "remove";
  reaction: string;
}

export function classifyReaction(
  associatedMessageType: number,
): ReactionClassification | null {
  if (
    associatedMessageType >= TAPBACK_ADD_MIN &&
    associatedMessageType <= TAPBACK_ADD_MAX
  ) {
    const reaction = tapbackNameForOffset(
      associatedMessageType - TAPBACK_ADD_MIN,
    );
    if (reaction) return { kind: "add", reaction };
  }
  if (associatedMessageType === TAPBACK_ADD_EMOJI) {
    return { kind: "add", reaction: "emoji" };
  }
  if (
    associatedMessageType >= TAPBACK_REMOVE_MIN &&
    associatedMessageType <= TAPBACK_REMOVE_MAX
  ) {
    const reaction = tapbackNameForOffset(
      associatedMessageType - TAPBACK_REMOVE_MIN,
    );
    if (reaction) return { kind: "remove", reaction };
  }
  if (associatedMessageType === TAPBACK_REMOVE_EMOJI) {
    return { kind: "remove", reaction: "emoji" };
  }
  return null;
}

export interface GroupActionFields {
  itemType: number;
  groupActionType: number;
  handleId: number | null;
  otherHandle: number | null;
  groupTitle: string | null;
}

// Verified directly against ReagentX/imessage-exporter's real, current
// `GroupAction::from_message` (imessage-database/src/tables/messages/models.rs, `develop` branch,
// fetched 2026-07-12) — the previous version of this function guessed a distinct item_type per
// icon/background/phone-number change, which does not match the real schema at all: item_type=3
// covers participant-left AND icon/background changes together, disambiguated by group_action_type,
// and phone-number-changed shares item_type=1/group_action_type=0 with participant_added,
// disambiguated by handle_id === other_handle (the sender changed their own number).
const ITEM_TYPE_PARTICIPANT_OR_PHONE_CHANGE = 1;
const ITEM_TYPE_NAME_CHANGE = 2;
const ITEM_TYPE_GROUP_META_CHANGE = 3;

const GROUP_ACTION_ADDED_OR_PHONE_CHANGED = 0;
const GROUP_ACTION_REMOVED = 1;

const GROUP_META_PARTICIPANT_LEFT = 0;
const GROUP_META_ICON_CHANGED = 1;
const GROUP_META_ICON_REMOVED = 2;
const GROUP_META_BACKGROUND_CHANGED = 4;
const GROUP_META_BACKGROUND_REMOVED = 6;

// A lookup rather than a switch: every item_type=3 case is a bare code→literal mapping with no
// per-case logic, so a table says exactly that and keeps this function's branching down to the two
// disambiguations that DO compare row fields. Note the gaps are deliberate — 3 and 5 are not
// group_action_type values imessage-exporter recognises, and an absent key here is `undefined`
// under noUncheckedIndexedAccess, which the `?? null` below turns into the same "not a group
// action" answer the old `default:` gave.
const GROUP_META_CHANGE_TYPES: Record<number, GroupChangeType> = {
  [GROUP_META_PARTICIPANT_LEFT]: "participant_left",
  [GROUP_META_ICON_CHANGED]: "icon_changed",
  [GROUP_META_ICON_REMOVED]: "icon_removed",
  [GROUP_META_BACKGROUND_CHANGED]: "background_changed",
  [GROUP_META_BACKGROUND_REMOVED]: "background_removed",
};

export function classifyGroupAction(
  row: GroupActionFields,
): GroupChangeType | null {
  const { itemType, groupActionType, handleId, otherHandle, groupTitle } = row;

  if (
    itemType === ITEM_TYPE_PARTICIPANT_OR_PHONE_CHANGE &&
    otherHandle !== null
  ) {
    if (groupActionType === GROUP_ACTION_ADDED_OR_PHONE_CHANGED) {
      return handleId === otherHandle
        ? "phone_number_changed"
        : "participant_added";
    }
    if (groupActionType === GROUP_ACTION_REMOVED) {
      return "participant_removed";
    }
    return null;
  }
  if (itemType === ITEM_TYPE_NAME_CHANGE) {
    return groupTitle !== null ? "name_changed" : null;
  }
  if (itemType === ITEM_TYPE_GROUP_META_CHANGE) {
    return GROUP_META_CHANGE_TYPES[groupActionType] ?? null;
  }
  return null;
}
