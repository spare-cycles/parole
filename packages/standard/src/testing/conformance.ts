import type { AdapterCapabilities } from "../capabilities.js";
import { chatIdOf, type StandardEvent } from "../events.js";
import { MessageRegular, type SystemAction } from "../message.js";

/**
 * The adapter half of the channels/threads conformance suite (spec §10, cases 6–15).
 *
 * Every checker is pure over what an adapter published (or answered) during a recorded-fixture
 * run, and returns the violations it found as readable sentences: assert `toEqual([])`, so a
 * failure prints every broken rule at once instead of stopping at the first.
 */
export type Violations = string[];

/**
 * Case 6: the announce-before rules, per process lifetime.
 *
 * Pass each process lifetime as its own run (`checkOrdering(beforeRestart, afterRestart)`): the
 * adapter's announced-chats/threads/workspaces sets are process-local, so every run must
 * re-announce what it names. Within a run: `workspace.upserted` before a `chat.upserted` naming
 * it, `chat.upserted` before anything naming the chat, `thread.upserted` before anything naming
 * the thread, and a state event (`group.changed` / `channel.changed`) before the system message
 * that renders it.
 */
export function checkOrdering(
  run: StandardEvent[],
  ...laterRuns: StandardEvent[][]
): Violations {
  return [run, ...laterRuns].flatMap((events, runIndex) =>
    checkOneRun(events, runIndex),
  );
}

interface RunState {
  workspaces: Set<string>;
  chats: Set<string>;
  threads: Set<string>;
  pendingStateEvents: Map<string, number>;
  violations: Violations;
}

function checkOneRun(events: StandardEvent[], runIndex: number): Violations {
  const state: RunState = {
    workspaces: new Set(),
    chats: new Set(),
    threads: new Set(),
    pendingStateEvents: new Map(),
    violations: [],
  };
  events.forEach((event, index) => {
    checkEventOrder(
      state,
      event,
      `run ${runIndex} event ${index} (${event.type})`,
    );
  });
  return state.violations;
}

function checkEventOrder(
  state: RunState,
  event: StandardEvent,
  at: string,
): void {
  const { violations, workspaces, chats, threads } = state;
  if (event.type === "workspace.upserted") {
    workspaces.add(event.workspace.id);
    return;
  }
  if (event.type === "chat.upserted") {
    const workspaceId = event.chat.workspaceId;
    if (workspaceId !== undefined && !workspaces.has(workspaceId)) {
      violations.push(
        `${at} names workspace ${workspaceId} before its workspace.upserted`,
      );
    }
    chats.add(event.chatId);
    return;
  }
  const chatId = chatIdOf(event);
  if (chatId !== undefined && !chats.has(chatId)) {
    violations.push(`${at} names chat ${chatId} before its chat.upserted`);
  }
  for (const threadId of threadIdsNamedBy(event)) {
    if (!threads.has(threadId)) {
      violations.push(
        `${at} names thread ${threadId} before its thread.upserted`,
      );
    }
  }
  if (event.type === "thread.upserted") {
    threads.add(event.thread.id);
  }
  trackStateEvents(state, event, at);
}

function trackStateEvents(
  state: RunState,
  event: StandardEvent,
  at: string,
): void {
  const { pendingStateEvents } = state;
  if (event.type === "group.changed" || event.type === "channel.changed") {
    pendingStateEvents.set(
      event.chatId,
      (pendingStateEvents.get(event.chatId) ?? 0) + 1,
    );
    return;
  }
  if (
    event.type !== "message.created" ||
    event.message.kind !== "system" ||
    !actionHasStateEvent(event.message.action)
  ) {
    return;
  }
  const pending = pendingStateEvents.get(event.chatId) ?? 0;
  if (pending === 0) {
    state.violations.push(
      `${at} system message ${event.message.id} (${event.message.action.action}) has no state event published before it`,
    );
  } else {
    pendingStateEvents.set(event.chatId, pending - 1);
  }
}

/** The thread ids an event names, other than the one a `thread.upserted` announces. */
export function threadIdsNamedBy(event: StandardEvent): string[] {
  switch (event.type) {
    case "message.created": {
      const ids = event.message.thread ? [event.message.thread.id] : [];
      if (
        event.message.kind === "system" &&
        event.message.action.action === "thread_started"
      ) {
        ids.push(event.message.action.threadId);
      }
      return ids;
    }
    case "message.edited":
      return event.content.scope === "message" && event.content.message.thread
        ? [event.content.message.thread.id]
        : [];
    case "typing.started":
    case "typing.stopped":
      return event.threadId ? [event.threadId] : [];
    case "thread.deleted":
      return [event.threadId];
    default:
      return [];
  }
}

// Actions that render a membership or naming change, which a group.changed or channel.changed
// carries. A pin, a thread start or an unnamed system post has no state event of its own.
function actionHasStateEvent(action: SystemAction): boolean {
  switch (action.action) {
    case "participant_joined":
    case "participant_left":
    case "participant_added":
    case "participant_removed":
    case "name_changed":
    case "topic_changed":
      return true;
    case "message_pinned":
    case "thread_started":
    case "other":
      return false;
    default:
      return action satisfies never;
  }
}

/** Case 7: a thread's messages carry its parent chat's id, never the thread's own platform channel. */
export function checkThreadRepliesInParentChat(
  events: StandardEvent[],
): Violations {
  const parentOf = new Map<string, string>();
  const violations: Violations = [];
  for (const event of events) {
    if (event.type === "thread.upserted") {
      parentOf.set(event.thread.id, event.thread.chatId);
    } else if (event.type === "message.created" && event.message.thread) {
      violations.push(
        ...checkReplyChat(parentOf, event, event.message.thread.id),
      );
    } else if (event.type === "thread.deleted") {
      const parent = parentOf.get(event.threadId);
      if (parent !== undefined && event.chatId !== parent) {
        violations.push(
          `thread.deleted ${event.threadId} has chatId ${event.chatId}, expected the parent chat ${parent}`,
        );
      }
    }
  }
  return violations;
}

function checkReplyChat(
  parentOf: Map<string, string>,
  event: Extract<StandardEvent, { type: "message.created" }>,
  threadId: string,
): Violations {
  const violations: Violations = [];
  const parent = parentOf.get(threadId);
  if (parent !== undefined && event.message.chatId !== parent) {
    violations.push(
      `message ${event.message.id} in thread ${threadId} has chatId ${event.message.chatId}, expected the parent chat ${parent}`,
    );
  }
  if (event.chatId !== event.message.chatId) {
    violations.push(
      `message.created ${event.message.id}: envelope chatId ${event.chatId} differs from message.chatId ${event.message.chatId}`,
    );
  }
  return violations;
}

export interface ExpectedIds {
  chatIds?: Iterable<string>;
  threadIds?: Iterable<string>;
  messageIds?: Iterable<string>;
}

/**
 * Case 8: after a platform-side id change, every published id is still one of the originals.
 * Each given set is exhaustive for its kind; an omitted set is not checked.
 */
export function checkStableIds(
  events: StandardEvent[],
  expected: ExpectedIds,
): Violations {
  const violations: Violations = [];
  const check = (kind: string, allowed: Iterable<string> | undefined) => {
    if (allowed === undefined) {
      return () => undefined;
    }
    const set = new Set(allowed);
    return (id: string, where: string) => {
      if (!set.has(id)) {
        violations.push(`${where} publishes ${kind} ${id}, not an original id`);
      }
    };
  };
  const chat = check("chatId", expected.chatIds);
  const thread = check("threadId", expected.threadIds);
  const message = check("messageId", expected.messageIds);
  events.forEach((event, index) => {
    const where = `event ${index} (${event.type})`;
    const chatId = chatIdOf(event);
    if (chatId !== undefined) chat(chatId, where);
    if (event.type === "message.created") {
      chat(event.message.chatId, where);
      message(event.message.id, where);
    }
    if (event.type === "thread.upserted") {
      thread(event.thread.id, where);
      if (event.thread.kind === "reply_chain") {
        message(event.thread.rootMessageId, where);
      }
    }
    for (const threadId of threadIdsNamedBy(event)) thread(threadId, where);
    if ("messageId" in event) message(event.messageId, where);
  });
  return violations;
}

/** Case 9: a bulk delete fans out to exactly one `message.deleted` per id. */
export function checkOneDeletePerMessage(
  events: StandardEvent[],
  expectedMessageIds: Iterable<string>,
): Violations {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (event.type === "message.deleted") {
      counts.set(event.messageId, (counts.get(event.messageId) ?? 0) + 1);
    }
  }
  const violations: Violations = [];
  const expected = new Set(expectedMessageIds);
  for (const id of expected) {
    const count = counts.get(id) ?? 0;
    if (count !== 1) {
      violations.push(
        `message.deleted for ${id} published ${count} times, expected 1`,
      );
    }
  }
  for (const id of counts.keys()) {
    if (!expected.has(id)) {
      violations.push(`message.deleted for unexpected message ${id}`);
    }
  }
  return violations;
}

/**
 * Case 10: a system post publishes a `MessageSystem` (after its state event, see
 * `checkOrdering`), and never a `MessageRegular` under the same id.
 */
export function checkSystemPost(
  events: StandardEvent[],
  messageId: string,
): Violations {
  const published = events.flatMap((event) =>
    event.type === "message.created" && event.message.id === messageId
      ? [event.message]
      : [],
  );
  if (published.length === 0) {
    return [`system post ${messageId} was never published`];
  }
  return published.flatMap((message) =>
    message.kind === "system"
      ? []
      : [`system post ${messageId} was published as kind "${message.kind}"`],
  );
}

/** Case 11: an update that changed neither text nor attachments publishes no `message.edited`. */
export function checkNoEdit(events: StandardEvent[]): Violations {
  return events.flatMap((event) =>
    event.type === "message.edited"
      ? [`message.edited published for ${event.messageId}`]
      : [],
  );
}

/** `app.request` bound, or a fetch against a running server. */
export type ConformanceRequest = (
  method: string,
  path: string,
  init?: { body?: FormData },
) => Promise<Response>;

/**
 * Case 12: every operation reported `false` answers 501, and no event type reported `false` is
 * published. `chat.upserted` and `connection.status` have no flag and are always allowed.
 * Probes use ids of the adapter's own platform, so a 501 cannot be a 400 for a foreign prefix.
 */
export async function checkCapabilityHonesty(options: {
  capabilities: AdapterCapabilities;
  events: StandardEvent[];
  request: ConformanceRequest;
}): Promise<Violations> {
  const { capabilities, events, request } = options;
  const violations: Violations = [];
  for (const event of events) {
    const flag = eventFlag(capabilities, event);
    if (flag !== null && !flag.enabled) {
      violations.push(
        `published ${event.type} while capability ${flag.name} is false`,
      );
    }
  }
  const disabled = operationProbes(capabilities).filter(
    (probe) => !probe.enabled,
  );
  const responses = await Promise.all(
    disabled.map((probe) =>
      request(probe.method, probe.path, { body: probe.body?.() }),
    ),
  );
  disabled.forEach((probe, index) => {
    const status = responses[index]!.status;
    if (status !== 501) {
      violations.push(
        `${probe.method} ${probe.path} answered ${status} while capability ${probe.name} is false, expected 501`,
      );
    }
  });
  return violations;
}

function eventFlag(
  caps: AdapterCapabilities,
  event: StandardEvent,
): { name: string; enabled: boolean } | null {
  const ev = caps.events;
  const conv = caps.conversations?.events;
  const flag = (name: string, enabled: boolean | undefined) => ({
    name,
    enabled: enabled ?? false,
  });
  switch (event.type) {
    case "chat.upserted":
    case "connection.status":
      return null;
    case "message.created":
      return event.message.kind === "system"
        ? flag("conversations.events.systemMessages", conv?.systemMessages)
        : flag("events.messageCreated", ev.messageCreated);
    case "message.edited":
      return flag("events.messageEdited", ev.messageEdited);
    case "message.deleted":
      return flag("events.messageDeleted", ev.messageDeleted);
    case "reaction.added":
      return flag("events.reactionAdded", ev.reactionAdded);
    case "reaction.removed":
      return flag("events.reactionRemoved", ev.reactionRemoved);
    case "receipt.read":
      return flag("events.receiptRead", ev.receiptRead);
    case "receipt.delivered":
      return flag("events.receiptDelivered", ev.receiptDelivered);
    case "typing.started":
    case "typing.stopped":
      return flag("events.typing", ev.typing);
    case "presence.changed":
      return flag("events.presence", ev.presence);
    case "group.changed":
      return flag("events.groupChanged", ev.groupChanged);
    case "workspace.upserted":
    case "workspace.removed":
      return flag(
        "conversations.events.workspaceUpserted",
        conv?.workspaceUpserted,
      );
    case "channel.changed":
      return flag("conversations.events.channelChanged", conv?.channelChanged);
    case "chat.deleted":
      return flag("conversations.events.chatDeleted", conv?.chatDeleted);
    case "thread.upserted":
      return flag("conversations.events.threadUpserted", conv?.threadUpserted);
    case "thread.deleted":
      return flag("conversations.events.threadDeleted", conv?.threadDeleted);
    case "reaction.cleared":
      return flag(
        "conversations.events.reactionCleared",
        conv?.reactionCleared,
      );
    case "reactions.replaced":
      return flag(
        "conversations.events.reactionsReplaced",
        conv?.reactionsReplaced,
      );
    case "participant.upserted":
      return flag(
        "conversations.events.participantUpserted",
        conv?.participantUpserted,
      );
    default:
      return event satisfies never;
  }
}

interface OperationProbe {
  name: string;
  enabled: boolean;
  method: string;
  path: string;
  body?: () => FormData;
}

function operationProbes(caps: AdapterCapabilities): OperationProbe[] {
  const p = caps.platform;
  const chatId = `${p}:chat:conformance`;
  const threadId = `${p}:thread:conformance`;
  const messageId = `${p}:msg:conformance`;
  const enc = encodeURIComponent;
  const sendForm = (extra: Record<string, string>) => () => {
    const body = new FormData();
    body.set("chatId", chatId);
    body.set("text", "conformance");
    for (const [key, value] of Object.entries(extra)) body.set(key, value);
    return body;
  };
  const ops = caps.operations;
  const conv = caps.conversations?.operations;
  return [
    {
      name: "operations.send",
      enabled: ops.send,
      method: "POST",
      path: "/messages",
      body: sendForm({}),
    },
    {
      name: "operations.listChats",
      enabled: ops.listChats,
      method: "GET",
      path: "/chats",
    },
    {
      name: "operations.history",
      enabled: ops.history,
      method: "GET",
      path: `/chats/${enc(chatId)}/history`,
    },
    {
      name: "operations.search",
      enabled: ops.search,
      method: "GET",
      path: "/search?q=conformance",
    },
    {
      name: "operations.getAttachment",
      enabled: ops.getAttachment,
      method: "GET",
      path: `/attachments/${enc(`${p}:att:conformance`)}`,
    },
    {
      name: "conversations.operations.listWorkspaces",
      enabled: conv?.listWorkspaces ?? false,
      method: "GET",
      path: "/workspaces",
    },
    {
      name: "conversations.operations.listThreads",
      enabled: conv?.listThreads ?? false,
      method: "GET",
      path: `/chats/${enc(chatId)}/threads`,
    },
    {
      name: "conversations.operations.threadHistory",
      enabled: conv?.threadHistory ?? false,
      method: "GET",
      path: `/threads/${enc(threadId)}/history`,
    },
    {
      name: "conversations.operations.sendToThread",
      enabled: conv?.sendToThread ?? false,
      method: "POST",
      path: "/messages",
      body: sendForm({ threadId }),
    },
    {
      name: "conversations.operations.createThread",
      enabled: conv?.createThread ?? false,
      method: "POST",
      path: `/chats/${enc(chatId)}/threads`,
      body: () => {
        const body = new FormData();
        body.set("from", "new");
        body.set("text", "conformance");
        return body;
      },
    },
    {
      name: "conversations.operations.editMessage",
      enabled: conv?.editMessage ?? false,
      method: "PATCH",
      path: `/messages/${enc(messageId)}`,
    },
    {
      name: "conversations.operations.deleteMessage",
      enabled: conv?.deleteMessage ?? false,
      method: "DELETE",
      path: `/messages/${enc(messageId)}`,
    },
    {
      name: "conversations.operations.react",
      enabled: conv?.react ?? false,
      method: "PUT",
      path: `/messages/${enc(messageId)}/reactions/conformance`,
    },
  ];
}

/**
 * Case 13: a send into a thread answers a `MessageRegular` in that thread, and when the platform
 * returned a message id (`platformReturnedId`, default true) the same id is later published in a
 * `message.created`.
 */
export async function checkSendIntoThread(options: {
  response: Response;
  threadId: string;
  events: StandardEvent[];
  platformReturnedId?: boolean;
}): Promise<Violations> {
  const { response, threadId, events, platformReturnedId = true } = options;
  if (response.status !== 200) {
    return [`send into thread answered ${response.status}, expected 200`];
  }
  const parsed = MessageRegular.safeParse(await response.json());
  if (!parsed.success) {
    return [
      `send into thread answered a body that is not a MessageRegular: ${parsed.error.message}`,
    ];
  }
  const violations: Violations = [];
  const message = parsed.data;
  if (message.thread?.id !== threadId) {
    violations.push(
      `send into thread answered thread ${message.thread?.id ?? "(none)"}, expected ${threadId}`,
    );
  }
  if (
    platformReturnedId &&
    !events.some(
      (event) =>
        event.type === "message.created" && event.message.id === message.id,
    )
  ) {
    violations.push(
      `send answered id ${message.id}, but no message.created published that id`,
    );
  }
  return violations;
}

/** Case 14: a send published state already forbids answers 400 and never reaches the platform. */
export async function checkRefusedLocally(options: {
  response: Response;
  platformCalls: number;
}): Promise<Violations> {
  const { response, platformCalls } = options;
  const violations: Violations = [];
  if (response.status !== 400) {
    violations.push(`refused send answered ${response.status}, expected 400`);
  } else {
    const body: unknown = await response.json().catch(() => null);
    const code =
      typeof body === "object" && body !== null && "code" in body
        ? body.code
        : undefined;
    if (code !== "VALIDATION_ERROR") {
      violations.push(
        `refused send answered code ${String(code)}, expected VALIDATION_ERROR`,
      );
    }
  }
  if (platformCalls !== 0) {
    violations.push(
      `refused send reached the platform ${platformCalls} times, expected 0`,
    );
  }
  return violations;
}

/**
 * Case 15: losing access (bot removed from a channel, a workspace or a private thread) publishes
 * lost access, never a deletion. Feed it the events of an access-loss scenario only.
 */
export function checkAccessLossNotDeletion(
  events: StandardEvent[],
): Violations {
  const violations = events.flatMap(accessLossDeletion);
  if (!events.some(isLostAccessSignal)) {
    violations.push("access loss published no lost-access signal");
  }
  return violations;
}

function accessLossDeletion(event: StandardEvent): Violations {
  switch (event.type) {
    case "chat.deleted":
      return [`access loss published chat.deleted for ${event.chatId}`];
    case "thread.deleted":
      return [`access loss published thread.deleted for ${event.threadId}`];
    case "workspace.removed":
      return event.reason === "deleted"
        ? [
            `access loss published workspace.removed { reason: "deleted" } for ${event.workspaceId}`,
          ]
        : [];
    default:
      return [];
  }
}

function isLostAccessSignal(event: StandardEvent): boolean {
  switch (event.type) {
    case "workspace.removed":
      return event.reason === "access_lost";
    case "channel.changed":
      return event.changes.access?.state === "lost";
    case "thread.upserted":
      return (
        event.thread.kind === "named" && event.thread.access?.state === "lost"
      );
    default:
      return false;
  }
}
