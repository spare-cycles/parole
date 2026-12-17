import { z } from "zod";
import {
  MmChannel,
  MmChannelMember,
  MmFileInfo,
  MmPostList,
  MmRole,
  MmTeam,
  MmUser,
} from "./mmSchemas.js";
import type { RequestPriority } from "./rateLimiter.js";
import type { RestTransport } from "./restClient.js";

/** Largest page the server serves (`per_page` is capped at 200 server-side). */
export const POSTS_PER_PAGE = 200;

const EmojiRecord = z.object({ name: z.string() });

/**
 * The read-only slice of Mattermost's REST API this adapter calls, one method per endpoint. Every
 * method takes the request priority: `background` for backfill and catch-up, `live` for work on
 * the live event path (spec §8).
 */
export class MattermostApi {
  private readonly rest: RestTransport;

  constructor(rest: RestTransport) {
    this.rest = rest;
  }

  me(): Promise<MmUser> {
    return this.rest.json({ path: "/users/me", priority: "live" }, MmUser);
  }

  myTeams(priority: RequestPriority): Promise<MmTeam[]> {
    return this.rest.json(
      { path: "/users/me/teams", priority },
      z.array(MmTeam),
    );
  }

  team(teamId: string, priority: RequestPriority): Promise<MmTeam> {
    return this.rest.json({ path: `/teams/${teamId}`, priority }, MmTeam);
  }

  /** Every channel "me" is in across all teams, D and G included, archived ones too. */
  myChannels(priority: RequestPriority): Promise<MmChannel[]> {
    return this.rest.json(
      {
        path: "/users/me/channels",
        query: { include_deleted: true },
        priority,
      },
      z.array(MmChannel),
    );
  }

  channel(channelId: string, priority: RequestPriority): Promise<MmChannel> {
    return this.rest.json(
      { path: `/channels/${channelId}`, priority },
      MmChannel,
    );
  }

  myMembership(
    channelId: string,
    priority: RequestPriority,
  ): Promise<MmChannelMember> {
    return this.rest.json(
      { path: `/channels/${channelId}/members/me`, priority },
      MmChannelMember,
    );
  }

  channelMemberIds(
    channelId: string,
    priority: RequestPriority,
  ): Promise<string[]> {
    return this.rest
      .json(
        {
          path: `/channels/${channelId}/members`,
          query: { per_page: 200 },
          priority,
        },
        z.array(z.object({ user_id: z.string() })),
      )
      .then((members) => members.map((member) => member.user_id));
  }

  rolesByName(names: string[], priority: RequestPriority): Promise<MmRole[]> {
    return this.rest.json(
      { method: "POST", path: "/roles/names", body: names, priority },
      z.array(MmRole),
    );
  }

  usersByIds(ids: string[], priority: RequestPriority): Promise<MmUser[]> {
    return this.rest.json(
      { method: "POST", path: "/users/ids", body: ids, priority },
      z.array(MmUser),
    );
  }

  usersByUsernames(
    names: string[],
    priority: RequestPriority,
  ): Promise<MmUser[]> {
    return this.rest.json(
      { method: "POST", path: "/users/usernames", body: names, priority },
      z.array(MmUser),
    );
  }

  /** Every post created, edited or deleted since `sinceMs` (capped server-side at 1000). */
  postsSince(
    channelId: string,
    sinceMs: number,
    priority: RequestPriority,
  ): Promise<MmPostList> {
    return this.rest.json(
      {
        path: `/channels/${channelId}/posts`,
        query: { since: sinceMs },
        priority,
      },
      MmPostList,
    );
  }

  /** One page of live posts, newest first, strictly older than `beforePostId` when given. */
  postsBefore(
    channelId: string,
    beforePostId: string | null,
    priority: RequestPriority,
  ): Promise<MmPostList> {
    return this.rest.json(
      {
        path: `/channels/${channelId}/posts`,
        query: { per_page: POSTS_PER_PAGE, before: beforePostId ?? undefined },
        priority,
      },
      MmPostList,
    );
  }

  fileInfo(fileId: string, priority: RequestPriority): Promise<MmFileInfo> {
    return this.rest.json(
      { path: `/files/${fileId}/info`, priority },
      MmFileInfo,
    );
  }

  fileBytes(
    fileId: string,
  ): Promise<{ data: Buffer; contentType: string | null }> {
    return this.rest.bytes({ path: `/files/${fileId}`, priority: "live" });
  }

  /** The custom-emoji image URL when `name` is a server custom emoji, else null (a standard emoji 404s). */
  async customEmojiImageUrl(name: string): Promise<string | null> {
    try {
      await this.rest.json(
        { path: `/emoji/name/${encodeURIComponent(name)}`, priority: "live" },
        EmojiRecord,
      );
    } catch (error) {
      if (error instanceof Error && "status" in error && error.status === 404) {
        return null;
      }
      throw error;
    }
    return `${this.rest.baseUrl}/api/v4/emoji/name/${encodeURIComponent(name)}/image`;
  }
}
