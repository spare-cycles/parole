import { POSTS_PER_PAGE } from "./api.js";
import type { MmChannel, MmPost, MmPostList } from "./mmSchemas.js";
import type { ServerBridge } from "./serverBridge.js";

// `posts?since=` answers at most this many posts (a server-side LIMIT with no ORDER BY, so a
// full answer is an arbitrary subset and its cursor cannot be advanced safely).
export const SINCE_RESPONSE_CAP = 1000;

function postsOf(list: MmPostList): MmPost[] {
  return list.order.flatMap((id) => {
    const post = list.posts[id];
    return post ? [post] : [];
  });
}

/**
 * Backfill (first run) and gap healing (every boot and reconnect) for one server (spec §7).
 *
 * Runs as a job queue beside the live event chain, never on it: a 90-day backfill must not hold
 * live events back. Both paths publish through the bridge's announce-before-use rules, so the two
 * interleave safely. Every page is confirmed by the broker before its cursor is persisted.
 */
export class ChannelSync {
  private readonly bridge: ServerBridge;
  private jobs: Promise<void> = Promise.resolve();
  private fullQueued = false;
  // Channels a pass is syncing right now: announcing one registers it for a sync of its own, which
  // would repeat the work the running pass is doing.
  private readonly inline: string[] = [];

  constructor(bridge: ServerBridge) {
    this.bridge = bridge;
  }

  /** Resolves once no job is queued or running, including jobs queued by the ones awaited. */
  async drain(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.jobs;
      await seen;
    } while (seen !== this.jobs);
  }

  /** A full pass (teams, channel list, every channel). Collapses while one is already queued. */
  scheduleFull(): void {
    if (this.fullQueued) {
      return;
    }
    this.fullQueued = true;
    this.run("full sync", async () => {
      this.fullQueued = false;
      await this.runFull();
    });
  }

  scheduleChannel(channelId: string): void {
    if (this.inline.includes(channelId)) {
      return;
    }
    this.run(`channel sync`, async () => {
      const channel = await this.bridge.loadChannel(channelId, true);
      await this.syncChannel(channel);
    });
  }

  private run(name: string, work: () => Promise<void>): void {
    this.jobs = this.jobs.then(work).catch((cause: unknown) => {
      this.bridge.log(`${name} failed; the next reconnect retries it`, cause);
    });
  }

  async runFull(): Promise<void> {
    const { bridge } = this;
    const teams = await bridge.api.myTeams("background");
    for (const team of teams) {
      bridge.cacheTeam(team);
    }
    await Promise.all(
      teams.map((team) => bridge.ensureWorkspace(team.id, true)),
    );
    const freshTeamIds = teams.map((team) => team.id);
    const goneTeams = bridge.state.teams.filter(
      (id) => !freshTeamIds.includes(id),
    );
    await Promise.all(
      goneTeams.map((id) => bridge.publishWorkspaceRemoved(id, "access_lost")),
    );
    bridge.state.teams = freshTeamIds;

    const channels = await bridge.api.myChannels("background");
    bridge.cacheChannels(channels);
    const freshChannelIds = channels.map((channel) => channel.id);
    for (const [id, entry] of Object.entries(bridge.state.channels)) {
      if (
        !freshChannelIds.includes(id) &&
        (entry.type === "O" || entry.type === "P")
      ) {
        await bridge.markLost(id);
      }
    }
    await bridge.saveState();
    for (const channel of channels) {
      if (bridge.isStopped) {
        return;
      }
      await this.syncChannel(channel);
    }
  }

  async syncChannel(channel: MmChannel): Promise<void> {
    this.inline.push(channel.id);
    try {
      await this.syncChannelInline(channel);
    } finally {
      this.inline.splice(this.inline.indexOf(channel.id), 1);
    }
  }

  private async syncChannelInline(channel: MmChannel): Promise<void> {
    const { bridge } = this;
    const regained = bridge.state.channels[channel.id]?.lostAt !== undefined;
    if (regained) {
      delete bridge.state.channels[channel.id]?.lostAt;
    }
    // Re-announced on every pass: it heals a name, topic or access change missed while down.
    await bridge.ensureChat(channel.id, true);
    const entry = bridge.state.channels[channel.id];
    if (!entry) {
      return;
    }
    await this.catchUp(channel, entry.lastUpdateAt);
    await this.backfill(channel);
  }

  private async catchUp(channel: MmChannel, since: number): Promise<void> {
    const { bridge } = this;
    const list = await bridge.api.postsSince(channel.id, since, "background");
    if (list.order.length >= SINCE_RESPONSE_CAP) {
      bridge.log(
        "catch-up answer hit the server's 1000-post cap; paging by creation time instead. Edits and deletions of posts older than the paged window may be missed",
      );
      await this.catchUpByPaging(channel, since);
      return;
    }
    const posts = postsOf(list).sort((a, b) => a.create_at - b.create_at);
    let reached = since;
    for (const post of posts) {
      await bridge.replay(post, since);
      reached = Math.max(reached, post.update_at, post.delete_at);
    }
    bridge.advance(channel.id, reached);
    await bridge.saveState();
  }

  private async catchUpByPaging(
    channel: MmChannel,
    since: number,
  ): Promise<void> {
    const { bridge } = this;
    let before: string | null = null;
    let reached = since;
    while (!bridge.isStopped) {
      const page = postsOf(
        await bridge.api.postsBefore(channel.id, before, "background"),
      );
      const last = page.at(-1);
      if (!last) {
        break;
      }
      for (const post of page
        .filter((candidate) => candidate.update_at > since)
        .reverse()) {
        await bridge.replay(post, since);
        reached = Math.max(reached, post.update_at);
      }
      if (last.create_at <= since || page.length < POSTS_PER_PAGE) {
        break;
      }
      before = last.id;
    }
    bridge.advance(channel.id, reached);
    await bridge.saveState();
  }

  /** First run: newest-first pages back to the configured depth, one confirmed page at a time (spec §7.1). */
  private async backfill(channel: MmChannel): Promise<void> {
    const { bridge } = this;
    const entry = bridge.state.channels[channel.id];
    while (entry?.backfill && !bridge.isStopped) {
      const progress = entry.backfill;
      const page = postsOf(
        await bridge.api.postsBefore(
          channel.id,
          progress.beforePostId,
          "background",
        ),
      );
      const last = page.at(-1);
      if (!last) {
        delete entry.backfill;
        break;
      }
      const inWindow = page.filter((post) => post.create_at >= progress.cutoff);
      for (const post of inWindow.reverse()) {
        await bridge.publishCreated(post, "backfill");
      }
      if (inWindow.length < page.length || page.length < POSTS_PER_PAGE) {
        delete entry.backfill;
      } else {
        progress.beforePostId = last.id;
      }
      await bridge.saveState();
    }
  }
}
