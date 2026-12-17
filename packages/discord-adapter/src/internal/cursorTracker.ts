import type {
  BackfillState,
  ChannelCursor,
  CursorStore,
} from "./cursorStore.js";
import { maxSnowflake } from "./snowflake.js";

export interface ChannelOrigin {
  guildId: string | null;
  parentId: string | null;
}

/**
 * The live view of the cursor file, persisted after every change once the broker has confirmed the
 * publish the change records (confirm-then-persist, as iMessage does). Saves are serialised so two
 * writes never race on the temp file.
 *
 * Gap healing has one subtlety: while a channel is being healed (`after` its old high-water), a
 * live message for it must not advance the persisted `high`, or a crash mid-heal would resume from
 * the live message and skip the rest of the gap. Live ids seen during a heal are held back and
 * folded in when the heal ends.
 */
export class CursorTracker {
  private readonly channels: Record<string, ChannelCursor>;
  readonly firstRun: boolean;
  private readonly healing = new Map<string, string | null>();
  private saving: Promise<void> = Promise.resolve();
  private readonly store: CursorStore;
  private readonly onSaveError: (error: unknown) => void;

  constructor(store: CursorStore, onSaveError: (error: unknown) => void) {
    this.store = store;
    this.onSaveError = onSaveError;
    const loaded = store.load();
    this.firstRun = loaded === null;
    this.channels = loaded ?? {};
  }

  get(channelId: string): ChannelCursor | undefined {
    return this.channels[channelId];
  }

  channelIds(): string[] {
    return Object.keys(this.channels);
  }

  /** Creates the record (initial backfill pending, down to `horizonMs`) if it does not exist. */
  ensure(
    channelId: string,
    origin: ChannelOrigin,
    horizonMs: number,
  ): ChannelCursor {
    const existing = this.channels[channelId];
    if (existing) {
      return existing;
    }
    const created: ChannelCursor = {
      ...origin,
      high: null,
      backfill: { state: "pending", horizonMs },
      threadsScannedAtMs: null,
    };
    this.channels[channelId] = created;
    return created;
  }

  /** A message id the broker confirmed for this channel. */
  observe(channelId: string, messageId: string): Promise<void> {
    const cursor = this.channels[channelId];
    if (!cursor) {
      return Promise.resolve();
    }
    if (this.healing.has(channelId)) {
      this.healing.set(
        channelId,
        maxSnowflake(this.healing.get(channelId) ?? null, messageId),
      );
      return Promise.resolve();
    }
    const next = maxSnowflake(cursor.high, messageId);
    if (next === cursor.high) {
      return Promise.resolve();
    }
    cursor.high = next;
    return this.persist();
  }

  beginHeal(channelId: string): void {
    this.healing.set(channelId, null);
  }

  /** Ends a heal that published every message up to `healedHigh` (confirmed). */
  endHeal(channelId: string, healedHigh: string | null): Promise<void> {
    const heldBack = this.healing.get(channelId) ?? null;
    this.healing.delete(channelId);
    const cursor = this.channels[channelId];
    if (!cursor) {
      return Promise.resolve();
    }
    cursor.high = maxSnowflake(cursor.high, maxSnowflake(healedHigh, heldBack));
    return this.persist();
  }

  /** Abandons a heal (the channel became unreadable): nothing it fetched is assumed published. */
  abortHeal(channelId: string): void {
    this.healing.delete(channelId);
  }

  setBackfill(channelId: string, backfill: BackfillState): Promise<void> {
    const cursor = this.channels[channelId];
    if (!cursor) {
      return Promise.resolve();
    }
    cursor.backfill = backfill;
    return this.persist();
  }

  setThreadsScanned(channelId: string, atMs: number): Promise<void> {
    const cursor = this.channels[channelId];
    if (!cursor) {
      return Promise.resolve();
    }
    cursor.threadsScannedAtMs = atMs;
    return this.persist();
  }

  remove(channelId: string): Promise<void> {
    if (!(channelId in this.channels)) {
      return Promise.resolve();
    }
    delete this.channels[channelId];
    return this.persist();
  }

  persist(): Promise<void> {
    this.saving = this.saving
      .then(() => this.store.save(this.channels))
      .catch((error: unknown) => {
        this.onSaveError(error);
      });
    return this.saving;
  }

  flush(): Promise<void> {
    return this.saving;
  }
}
