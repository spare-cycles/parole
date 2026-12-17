import type { Chat } from "@parole/standard/contract";
import { useCallback, useMemo, useState } from "react";
import { createClient, supports } from "./api.js";
import { ChatList } from "./ChatList.js";
import { ChatView } from "./ChatView.js";
import { ErrorNotice } from "./ErrorNotice.js";
import { SettingsPage } from "./SettingsPage.js";
import { loadSettings, type Settings, saveSettings } from "./settings.js";
import { useAsync } from "./useAsync.js";

function Browser({ baseUrl }: { baseUrl: string }) {
  const client = useMemo(() => createClient(baseUrl), [baseUrl]);
  const load = useCallback(async () => {
    const capabilities = await client.capabilities();
    const features = supports(capabilities);
    const chats = features.listChats ? await client.chats() : [];
    return { capabilities, features, chats };
  }, [client]);
  const { state, reload } = useAsync(load);
  const [selected, setSelected] = useState<Chat | null>(null);

  if (state.status === "loading") {
    return <p className="notice">Loading…</p>;
  }
  if (state.status === "error") {
    return (
      <>
        <ErrorNotice error={state.error} />
        <button type="button" onClick={reload}>
          Retry
        </button>
      </>
    );
  }
  const { features, chats } = state.data;
  return (
    <div className="browser">
      <aside>
        <button type="button" onClick={reload}>
          Refresh
        </button>
        {features.listChats ? (
          <ChatList
            chats={chats}
            selectedId={selected?.id ?? null}
            onSelect={setSelected}
          />
        ) : (
          <p className="notice">This server does not list chats.</p>
        )}
      </aside>
      <main>
        {selected && features.history ? (
          <ChatView
            client={client}
            chat={selected}
            threadsSupported={features.threads}
          />
        ) : (
          <p className="notice">Select a chat.</p>
        )}
      </main>
    </div>
  );
}

export function App() {
  const [settings, setSettings] = useState<Settings | null>(() =>
    loadSettings(window.localStorage),
  );
  const [page, setPage] = useState<"chats" | "settings">(
    settings ? "chats" : "settings",
  );
  return (
    <>
      <nav>
        <strong>Parole</strong>
        <button
          type="button"
          aria-current={page === "chats"}
          disabled={!settings}
          onClick={() => setPage("chats")}
        >
          Chats
        </button>
        <button
          type="button"
          aria-current={page === "settings"}
          onClick={() => setPage("settings")}
        >
          Settings
        </button>
      </nav>
      {page === "settings" || !settings ? (
        <SettingsPage
          settings={settings}
          onSave={(next) => {
            saveSettings(window.localStorage, next);
            setSettings(next);
            setPage("chats");
          }}
        />
      ) : (
        <Browser key={settings.baseUrl} baseUrl={settings.baseUrl} />
      )}
    </>
  );
}
