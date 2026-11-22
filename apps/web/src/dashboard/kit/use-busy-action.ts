import { useRef, useState } from "react";
import { ApiError, errorText } from "../../shared/errors.ts";

export function useBusyAction() {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run<T>(action: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
    if (pending.current) return { ok: false };
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const value = await action();
      return { ok: true, value };
    } catch (failure) {
      setError(
        failure instanceof Error && !(failure instanceof ApiError) && failure.message
          ? failure.message
          : errorText(failure),
      );
      return { ok: false };
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return { busy, error, setError, run };
}
