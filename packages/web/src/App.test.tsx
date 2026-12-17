import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import {
  capabilitiesBody,
  channelBody,
  chatId,
  deletedBody,
  dmBody,
  json,
  regularBody,
  systemBody,
} from "./fixtures.js";
import { saveSettings } from "./settings.js";

function serve(routes: Record<string, () => Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const handler = routes[new URL(url).pathname];
      return handler
        ? handler()
        : json({ code: "NOT_FOUND", platform: "t", message: "no" }, 404);
    }),
  );
}

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("App", () => {
  it("opens on settings, tests the connection and shows what the server supports", async () => {
    serve({ "/capabilities": () => json(capabilitiesBody) });
    render(<App />);
    fireEvent.change(screen.getByLabelText("Parole server URL"), {
      target: { value: "http://parole.test" },
    });
    fireEvent.click(screen.getByText("Test connection"));
    expect(await screen.findByText("Yes: Message history")).toBeTruthy();
    expect(screen.getByText("No: Threads")).toBeTruthy();
  });

  it("lists chats and renders regular, system and deleted messages", async () => {
    saveSettings(window.localStorage, { baseUrl: "http://parole.test" });
    serve({
      "/capabilities": () => json(capabilitiesBody),
      "/chats": () => json({ chats: [dmBody, channelBody] }),
      [`/chats/${encodeURIComponent(chatId)}/history`]: () =>
        json({ messages: [regularBody, systemBody, deletedBody] }),
    });
    render(<App />);
    fireEvent.click(await screen.findByText("#general"));
    expect(await screen.findByText("hello")).toBeTruthy();
    expect(screen.getByText(/Ada joined #general/)).toBeTruthy();
    expect(screen.getByText("Message deleted")).toBeTruthy();
    expect(screen.queryByText("Threads")).toBeNull();
  });

  it("shows a server that breaks the standard as such, not as a crash", async () => {
    saveSettings(window.localStorage, { baseUrl: "http://parole.test" });
    serve({
      "/capabilities": () => json(capabilitiesBody),
      "/chats": () => json({ chats: [{ kind: "teleport" }] }),
    });
    render(<App />);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "outside the Parole standard",
      ),
    );
  });
});
