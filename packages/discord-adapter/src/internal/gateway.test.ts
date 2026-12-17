import { GatewayIntentBits } from "discord-api-types/v10";
import { describe, expect, it } from "vitest";
import { gatewayIntents, isFatalGatewayClose } from "./gateway.js";

describe("gateway", () => {
  it("always asks for MESSAGE_CONTENT, and for GUILD_MEMBERS only when opted in", () => {
    const without = gatewayIntents({ guildMembers: false });
    const withMembers = gatewayIntents({ guildMembers: true });
    expect(without & GatewayIntentBits.MessageContent).toBeTruthy();
    expect(without & GatewayIntentBits.GuildMembers).toBe(0);
    expect(withMembers & GatewayIntentBits.GuildMembers).toBeTruthy();
  });

  it("treats a bad token or disallowed intents as unrecoverable, a resumable close as not", () => {
    expect(isFatalGatewayClose(4004)).toBe(true);
    expect(isFatalGatewayClose(4014)).toBe(true);
    expect(isFatalGatewayClose(4000)).toBe(false);
  });
});
