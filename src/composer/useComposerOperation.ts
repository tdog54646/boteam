import { useRef, useState } from "react";
import { errorText } from "../ui";

// A click and a key event can arrive before React has painted the busy state.
export function useComposerOperation() {
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(operation: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (e) {
      setError(errorText(e));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return { busy, isBusy: () => locked.current, run, error, setError };
}
