import { z } from "zod";

export const SETTINGS_STORAGE_KEY = "parole.settings";

export const Settings = z.strictObject({
  baseUrl: z.url({ protocol: /^https?$/ }),
});
export type Settings = z.infer<typeof Settings>;

/** Normalizes what the user typed: trims, drops trailing slashes so paths append cleanly. */
export function parseBaseUrl(input: string): Settings | null {
  const trimmed = input.trim().replace(/\/+$/, "");
  const parsed = Settings.safeParse({ baseUrl: trimmed });
  return parsed.success ? parsed.data : null;
}

export function loadSettings(
  storage: Pick<Storage, "getItem">,
): Settings | null {
  const raw = storage.getItem(SETTINGS_STORAGE_KEY);
  if (raw === null) {
    return null;
  }
  try {
    const parsed = Settings.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function saveSettings(
  storage: Pick<Storage, "setItem">,
  settings: Settings,
): void {
  storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
}
