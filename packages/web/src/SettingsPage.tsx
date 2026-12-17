import type { AdapterCapabilities } from "@parole/standard/contract";
import { useState } from "react";
import { type ApiError, createClient, supports, toApiError } from "./api.js";
import { ErrorNotice } from "./ErrorNotice.js";
import { parseBaseUrl, type Settings } from "./settings.js";

type TestResult =
  | { status: "idle" }
  | { status: "testing" }
  | { status: "ok"; capabilities: AdapterCapabilities }
  | { status: "failed"; error: ApiError };

function featureList(capabilities: AdapterCapabilities) {
  const features = supports(capabilities);
  return [
    { label: "Chat list", on: features.listChats },
    { label: "Message history", on: features.history },
    { label: "Threads", on: features.threads },
    { label: "Workspaces", on: features.workspaces },
  ];
}

export function SettingsPage({
  settings,
  onSave,
}: {
  settings: Settings | null;
  onSave: (settings: Settings) => void;
}) {
  const [input, setInput] = useState(settings?.baseUrl ?? "");
  const [result, setResult] = useState<TestResult>({ status: "idle" });
  const parsed = parseBaseUrl(input);

  async function testConnection() {
    if (!parsed) {
      return;
    }
    setResult({ status: "testing" });
    try {
      const capabilities = await createClient(parsed.baseUrl).capabilities();
      setResult({ status: "ok", capabilities });
    } catch (cause) {
      setResult({
        status: "failed",
        error: toApiError(cause),
      });
    }
  }

  return (
    <form
      className="settings"
      onSubmit={(event) => {
        event.preventDefault();
        if (parsed) {
          onSave(parsed);
        }
      }}
    >
      <h2>Server</h2>
      <label>
        Parole server URL
        <input
          type="url"
          value={input}
          placeholder="http://localhost:3002"
          onChange={(event) => {
            setInput(event.target.value);
            setResult({ status: "idle" });
          }}
        />
      </label>
      {input !== "" && !parsed ? (
        <p className="notice error">Enter a full http:// or https:// URL.</p>
      ) : null}
      <div className="row">
        <button type="button" disabled={!parsed} onClick={testConnection}>
          Test connection
        </button>
        <button type="submit" disabled={!parsed}>
          Save
        </button>
      </div>
      {result.status === "testing" ? <p className="notice">Testing…</p> : null}
      {result.status === "failed" ? <ErrorNotice error={result.error} /> : null}
      {result.status === "ok" ? (
        <div className="notice ok" role="status">
          <p>
            Connected to <strong>{result.capabilities.platform}</strong>. It
            supports:
          </p>
          <ul>
            {featureList(result.capabilities).map(({ label, on }) => (
              <li key={label} className={on ? "on" : "off"}>
                {on ? "Yes" : "No"}: {label}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </form>
  );
}
