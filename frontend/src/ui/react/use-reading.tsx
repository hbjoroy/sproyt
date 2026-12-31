import { Button, Status } from "@sproyt/ui/react";
import { useCallback, useEffect, useRef, useState } from "react";

/** Reads a list when its page opens, and again when the person returns to the
 * window. A command to read it once more appears only when a reading failed.
 * A list that is not on screen yet passes `null`; every other change of `revision` reads again. */
export function useReading<T>(key: string, capture: () => () => boolean, read: () => Promise<T>, revision: string | null = "") {
  const [state, setState] = useState<{ key: string; value: T }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const attempt = useRef(0);
  const latest = useRef({ capture, read }); latest.current = { capture, read };
  const reload = useCallback(async () => {
    const admitted = latest.current.capture(), current = ++attempt.current;
    if (!admitted()) return;
    const live = () => current === attempt.current && admitted();
    setBusy(true);
    try { const value = await latest.current.read(); if (live()) { setState({ key, value }); setError(""); } }
    catch (cause) { if (live()) setError(cause instanceof Error ? cause.message : "Kunne ikkje hente lista."); }
    finally { if (live()) setBusy(false); }
  }, [key]);
  useEffect(() => {
    if (revision === null) return;
    const refresh = () => void reload();
    refresh();
    window.addEventListener("focus", refresh);
    return () => { attempt.current++; window.removeEventListener("focus", refresh); };
  }, [reload, revision]);
  return {
    value: state?.key === key ? state.value : undefined, reload, busy,
    failure: error && <Status tone="error">{error} <Button variant="quiet" busy={busy} onClick={() => void reload()}>Prøv igjen</Button></Status>
  };
}
