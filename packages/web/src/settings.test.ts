import { describe, expect, it } from "vitest";
import {
  loadSettings,
  parseBaseUrl,
  SETTINGS_STORAGE_KEY,
  saveSettings,
} from "./settings.js";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

describe("settings", () => {
  it("normalizes the typed URL and refuses anything that is not http(s)", () => {
    expect(parseBaseUrl("  http://localhost:3002/// ")?.baseUrl).toBe(
      "http://localhost:3002",
    );
    expect(parseBaseUrl("localhost:3002")).toBeNull();
    expect(parseBaseUrl("ftp://host")).toBeNull();
    expect(parseBaseUrl("")).toBeNull();
  });

  it("round-trips through storage, and ignores corrupt stored values", () => {
    const storage = memoryStorage();
    saveSettings(storage, { baseUrl: "https://parole.test" });
    expect(loadSettings(storage)).toEqual({ baseUrl: "https://parole.test" });
    expect(
      loadSettings(memoryStorage({ [SETTINGS_STORAGE_KEY]: "{not json" })),
    ).toBeNull();
    expect(
      loadSettings(memoryStorage({ [SETTINGS_STORAGE_KEY]: '{"baseUrl":3}' })),
    ).toBeNull();
  });
});
