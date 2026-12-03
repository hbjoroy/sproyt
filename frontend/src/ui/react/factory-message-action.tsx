import { Button } from "@sproyt/ui/react";
import { useEffect, useRef, useState } from "react";
import type { SoftwareFactoryApi } from "../../software-factory";

// Mounted only while this message's menu is open. Failed capability discovery
// must never escape into ordinary chat or carry an old account's rights forward.
export function FactoryMessageMenuAction({ api, owner, channel, accountEpoch, busy, admitted, onStart }: {
  api: Pick<SoftwareFactoryApi, "available">; owner: string; channel: string; accountEpoch: number;
  busy: boolean; admitted: () => boolean; onStart: () => void;
}) {
  const scope = `${owner}:${channel}:${accountEpoch}`;
  const [availability, setAvailability] = useState({ scope, value: false });
  const current = useRef({ scope, admitted }); current.current = { scope, admitted };
  useEffect(() => {
    let active = true;
    setAvailability({ scope, value: false });
    const live = () => active && current.current.scope === scope && current.current.admitted();
    void Promise.resolve().then(() => api.available(owner, channel, live))
      .then(value => { if (live()) setAvailability({ scope, value }); })
      .catch(() => { if (live()) setAvailability({ scope, value: false }); });
    return () => { active = false; };
  }, [api, owner, channel, accountEpoch, scope]);
  if (availability.scope !== scope || !availability.value || !admitted()) return null;
  return <Button variant="quiet" disabled={busy} onClick={() => { if (current.current.scope === scope && current.current.admitted()) onStart(); }}>
    {busy ? "Avklarar fabrikksak …" : "Start fabrikksak"}
  </Button>;
}
