import { useCallback, useEffect, useState } from "react";
import { type ApiError, toApiError } from "./api.js";

export type AsyncState<T> =
  | { status: "loading" }
  | { status: "error"; error: ApiError }
  | { status: "ready"; data: T };

/** Runs `load` on mount and whenever it changes; `reload` runs it again. */
export function useAsync<T>(load: () => Promise<T>): {
  state: AsyncState<T>;
  reload: () => void;
} {
  const [state, setState] = useState<AsyncState<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the reload trigger.
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    load().then(
      (data) => !cancelled && setState({ status: "ready", data }),
      (cause) =>
        !cancelled &&
        setState({
          status: "error",
          error: toApiError(cause),
        }),
    );
    return () => {
      cancelled = true;
    };
  }, [load, attempt]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { state, reload };
}
