import { Status } from "@sproyt/ui/react";
import { useRef, useState } from "react";

/** One mutation at a time, with its result announced where it was started.
 * `capture` drops results that arrive after the account or resource changed. */
export function useOperation(capture?: () => () => boolean) {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const run = async (action: (admitted: () => boolean) => Promise<unknown>, success = "") => {
    const admitted = capture?.() ?? (() => true);
    if (pending.current || !admitted()) return;
    pending.current = true;
    setBusy(true); setError(""); setNotice("");
    try { await action(admitted); if (admitted()) setNotice(success); }
    catch (error) { if (admitted()) setError(error instanceof Error ? error.message : "Handlinga feila. Prøv igjen."); }
    finally { pending.current = false; if (admitted()) setBusy(false); }
  };
  return { busy, error, run, feedback: <>{error && <Status tone="error">{error}</Status>}{notice && <Status>{notice}</Status>}</> };
}
