import { randomUUID } from "node:crypto";
import {
  type ChatId,
  type GroupChangeType,
  type Message,
  type MessageId,
  makeChatId,
  makeMessageId,
  makeParticipantId,
  type ParticipantId,
  type StandardEvent,
} from "@parole/standard";
import { decodeEditHistory } from "./blobDecoder.js";
import {
  appleTimeToDate,
  type FiveCursors,
  type RawMessageRow,
} from "./database.js";
import { classifyGroupAction, classifyReaction } from "./mapping.js";

const SELF_NATIVE_ID = "self";
const UNKNOWN_NATIVE_ID = "unknown";
const RECEIPT_PARTICIPANT_UNRESOLVED = "unknown";

const PARTICIPANT_DETAIL_CHANGE_TYPES = new Set<GroupChangeType>([
  "participant_added",
  "participant_removed",
  "phone_number_changed",
]);

function resolveParticipantNativeId(row: RawMessageRow): string {
  return row.isFromMe
    ? SELF_NATIVE_ID
    : (row.senderHandle ?? UNKNOWN_NATIVE_ID);
}

// chat.db stores a tapback/edit's target as a part-indexed guid ("p:0/AAAA-BBBB") or a
// bare-part guid ("bp:AAAA-BBBB"), never the plain message guid the target row itself uses
// (mapRowToMessage's MessageId is always built from the bare guid). Left unstripped, the
// prefixed id never equals its target's real MessageId, so no consumer could ever attach the
// reaction/mutation to the message it's about.
const ASSOCIATED_MESSAGE_GUID_PREFIX = /^(?:p:\d+\/|bp:)/;

function stripAssociatedMessagePrefix(guid: string): string {
  return guid.replace(ASSOCIATED_MESSAGE_GUID_PREFIX, "");
}

/**
 * The only things this module needs beyond the row itself: two read-only chat.db lookups and the
 * caller's own row→Message mapper.
 *
 * Narrower than `ImessageDatabase` on purpose (SPC-52). That class is the concrete node:sqlite
 * wrapper, so typing this against it would drag a real (or fully faked) database into every test
 * of logic that does not need one — the exact coupling that kept this code reachable only through
 * a fully-wired `Watcher`. Two function properties is all it actually depends on.
 */
export interface EventMapperLookups {
  /** Native handle ids of a chat's participants, by chat ROWID. */
  queryParticipantsForChat: (chatRowId: number) => string[];
  /** A handle's native id (phone number / email), by handle ROWID. */
  resolveHandleNativeId: (handleRowId: number) => string | null;
  /**
   * Row → Message. A parameter rather than a direct `mapRowToMessage` import because
   * `ImessageBackend` supplies a variant that hydrates a message's real attachments, which needs
   * DB access and AttachmentStore registration this module has no reference to.
   */
  mapRowToMessage: (row: RawMessageRow) => Message;
}

/**
 * Derives the standard events one poll's worth of chat.db rows implies, given where the five
 * cursors were before that poll.
 *
 * Extracted out of `Watcher` (SPC-52): everything here is a stateless function of
 * `(row, cursors, lookups)`, while what stays behind in `Watcher` — poll scheduling, the
 * emit-before-any-await ordering rule, cursor durability — is governed by invariants this code
 * has no part in.
 *
 * NOT free of I/O, and callers must treat it accordingly: `lookups` reads chat.db, a live file
 * Messages.app writes concurrently, so a SQLITE_BUSY here is ordinary and this call belongs inside
 * the caller's own error guard (see `Watcher.runPoll`).
 */
export function rowsToEvents(
  rows: RawMessageRow[],
  since: FiveCursors,
  lookups: EventMapperLookups,
): StandardEvent[] {
  const events: StandardEvent[] = [];
  for (const row of rows) {
    if (row.rowid > since.messageRowId) {
      appendNewRowEvent(events, row, lookups);
      continue;
    }
    appendMutationEvents(events, row, since, lookups);
  }
  return events;
}

function appendNewRowEvent(
  events: StandardEvent[],
  row: RawMessageRow,
  lookups: EventMapperLookups,
): void {
  const reaction = classifyReaction(row.associatedMessageType);
  if (reaction) {
    const nowIso = new Date().toISOString();
    const targetGuid = row.associatedMessageGuid
      ? stripAssociatedMessagePrefix(row.associatedMessageGuid)
      : row.guid;
    const targetMessageId = makeMessageId("imessage", targetGuid);
    if (reaction.kind === "add") {
      events.push({
        eventId: randomUUID(),
        platform: "imessage",
        chatId: makeChatId("imessage", String(row.chatId)),
        occurredAt: nowIso,
        type: "reaction.added",
        messageId: targetMessageId,
        participantId: makeParticipantId(
          "imessage",
          "handle",
          resolveParticipantNativeId(row),
        ),
        reaction: reaction.reaction,
        reactedAt: nowIso,
      });
    } else {
      events.push({
        eventId: randomUUID(),
        platform: "imessage",
        chatId: makeChatId("imessage", String(row.chatId)),
        occurredAt: nowIso,
        type: "reaction.removed",
        messageId: targetMessageId,
        participantId: makeParticipantId(
          "imessage",
          "handle",
          resolveParticipantNativeId(row),
        ),
        reaction: reaction.reaction,
        removedAt: nowIso,
      });
    }
    return;
  }

  const groupChangeType = classifyGroupAction(row);
  if (groupChangeType) {
    events.push({
      eventId: randomUUID(),
      platform: "imessage",
      chatId: makeChatId("imessage", String(row.chatId)),
      occurredAt: new Date().toISOString(),
      type: "group.changed",
      changeType: groupChangeType,
      details: buildGroupChangeDetails(groupChangeType, row, lookups),
    });
    return;
  }

  events.push({
    eventId: randomUUID(),
    platform: "imessage",
    chatId: makeChatId("imessage", String(row.chatId)),
    occurredAt: new Date().toISOString(),
    type: "message.created",
    message: lookups.mapRowToMessage(row),
  });
}

function appendMutationEvents(
  events: StandardEvent[],
  row: RawMessageRow,
  since: FiveCursors,
  lookups: EventMapperLookups,
): void {
  const chatId = makeChatId("imessage", String(row.chatId));
  const messageId = makeMessageId("imessage", row.guid);

  if (row.dateEdited > since.dateEdited && row.messageSummaryInfo) {
    appendEditEvents(events, row, chatId, messageId, since.dateEdited);
  }
  if (row.dateRetracted > since.dateRetracted) {
    const nowIso = new Date().toISOString();
    events.push({
      eventId: randomUUID(),
      platform: "imessage",
      chatId,
      occurredAt: nowIso,
      type: "message.deleted",
      messageId,
      deletedAt: nowIso,
    });
  }
  // Read/delivered receipts only make sense for messages the local user SENT: chat.db also
  // bumps date_read on messages the user RECEIVED (whenever they open Messages.app and read
  // their own incoming message) — that reflects the local device owner's own action, not a
  // remote participant's receipt, and emitting a receipt event for it would misattribute it.
  if (row.isFromMe) {
    if (row.dateRead > since.dateRead) {
      const nowIso = new Date().toISOString();
      events.push({
        eventId: randomUUID(),
        platform: "imessage",
        chatId,
        occurredAt: nowIso,
        type: "receipt.read",
        messageId,
        participantId: resolveReceiptParticipantId(row, lookups),
        readAt: nowIso,
      });
    }
    if (row.dateDelivered > since.dateDelivered) {
      const nowIso = new Date().toISOString();
      events.push({
        eventId: randomUUID(),
        platform: "imessage",
        chatId,
        occurredAt: nowIso,
        type: "receipt.delivered",
        messageId,
        participantId: resolveReceiptParticipantId(row, lookups),
        deliveredAt: nowIso,
      });
    }
  }
}

// chat.db's date_read/date_delivered are single scalar columns on the message row itself — there
// is no per-participant receipt table, so a group chat's receipt can only ever mean "some
// participant read/received it", never a specific one (a genuine schema limitation, not a gap in
// this adapter). A 1:1 chat has exactly one other participant, so it IS fully resolvable there.
function resolveReceiptParticipantId(
  row: RawMessageRow,
  lookups: EventMapperLookups,
): ParticipantId {
  const participants = lookups.queryParticipantsForChat(row.chatId);
  const nativeId =
    participants.length === 1
      ? (participants[0] ?? RECEIPT_PARTICIPANT_UNRESOLVED)
      : RECEIPT_PARTICIPANT_UNRESOLVED;
  return makeParticipantId("imessage", "handle", nativeId);
}

// Only name_changed and the participant/phone-number-identity changes carry further identity
// info in chat.db's own schema — participant_left/icon_*/background_* don't (confirmed against
// imessage-exporter's own GroupAction enum: ParticipantLeft is a bare unit variant there too).
function buildGroupChangeDetails(
  changeType: GroupChangeType,
  row: RawMessageRow,
  lookups: EventMapperLookups,
): Record<string, unknown> {
  if (changeType === "name_changed") {
    return { groupTitle: row.groupTitle };
  }
  if (PARTICIPANT_DETAIL_CHANGE_TYPES.has(changeType) && row.otherHandle) {
    const nativeId = lookups.resolveHandleNativeId(row.otherHandle);
    if (nativeId !== null) {
      return {
        participantId: makeParticipantId("imessage", "handle", nativeId),
      };
    }
  }
  return {};
}

// `decodeEditHistory` only ever holds PRIOR versions of the text — the current, most-recently
// seen version lives in `row.text`/`row.dateEdited`, never inside the blob itself. Appending a
// synthetic final entry for `row.text` is what makes the latest edit actually observable, and
// pairing each entry with the one before it (rather than repeating the same text for both
// previousText and newText) is what makes the event convey a real delta. Filtering by each
// entry's own `editedAt` — instead of a shared "how many have I emitted" counter — is what lets
// an independently-catching-up subscriber compute its own correct slice without depending on
// what the live poll has already broadcast to other subscribers.
function appendEditEvents(
  events: StandardEvent[],
  row: RawMessageRow,
  chatId: ChatId,
  messageId: MessageId,
  sinceDateEdited: number,
): void {
  if (!row.messageSummaryInfo) {
    return;
  }
  const history = decodeEditHistory(row.messageSummaryInfo);
  const timeline = [
    ...history,
    { text: row.text, editedAt: appleTimeToDate(row.dateEdited) },
  ];
  const sinceMs = appleTimeToDate(sinceDateEdited).getTime();
  // A running variable (rather than indexing timeline[i - 1]) avoids noUncheckedIndexedAccess
  // false positives while keeping the exact same pairing: each entry's previousText is
  // whichever entry immediately preceded it in the full timeline, independent of whether that
  // prior entry itself passed the sinceMs filter.
  let previousEntry: (typeof timeline)[number] | null = null;
  for (const entry of timeline) {
    if (entry.editedAt.getTime() > sinceMs) {
      events.push({
        eventId: randomUUID(),
        platform: "imessage",
        chatId,
        occurredAt: new Date().toISOString(),
        type: "message.edited",
        messageId,
        previousText: previousEntry ? previousEntry.text : null,
        newText: entry.text ?? "",
        editedAt: entry.editedAt.toISOString(),
        content: { scope: "text" },
      });
    }
    previousEntry = entry;
  }
}
