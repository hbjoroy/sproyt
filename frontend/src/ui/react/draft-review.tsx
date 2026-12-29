import { Button, Dialog } from "@sproyt/ui/react";
import { useEffect, useRef, useState } from "react";
import type { MediaObject } from "../../types";

const labels = {
  child_exploitation: "Mogleg seksuell utnytting av barn",
  sexual_violence: "Mogleg seksuell vald",
  coercion: "Mogleg tvang eller mishandling",
  violence: "Mogleg alvorleg vald",
  injury: "Mogleg alvorleg personskade",
  sexual: "Mogleg seksuelt eksplisitt innhald",
  uncertain: "Modellen er usikker på motivet",
};
type Review = "pending" | "unknown" | "off" | string[];

function decode(value: unknown): Review {
  if (!value || typeof value !== "object" || !("state" in value)) return "unknown";
  if (value.state === "off" || value.state === "pending") return value.state;
  if (value.state !== "reviewed" || !("flags" in value)) return "unknown";
  const flags = value.flags as Record<string, unknown> | null;
  const keys = Object.keys(labels) as (keyof typeof labels)[];
  if (!flags || Object.keys(flags).length !== keys.length || keys.some(k => typeof flags[k] !== "boolean")) return "unknown";
  return keys.filter(k => flags[k]).map(k => labels[k]);
}

async function requestReview(id: string, signal: AbortSignal): Promise<Review> {
  const url = new URL(`/api/v1/media/${encodeURIComponent(id)}/review`, location.origin);
  const participant = new URLSearchParams(location.search).get("participant");
  if (participant) url.searchParams.set("participant", participant);
  const response = await fetch(url, { method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: "{}", signal });
  return response.ok ? decode(await response.json()) : "unknown";
}

// Keep results only for currently attached IDs. Adding a second image must not
// cancel or restart the first review. Never persist the model's judgement.
export function useDraftReviews(media: readonly MediaObject[]) {
  const ids = media.filter(m => m.content_type.startsWith("image/")).map(m => m.id);
  const key = JSON.stringify(ids);
  const running = useRef(new Map<string, AbortController>());
  const [results, setResults] = useState(new Map<string, Review>());
  useEffect(() => () => {
    for (const request of running.current.values()) request.abort();
    running.current.clear();
  }, []);
  useEffect(() => {
    const active = new Set<string>(JSON.parse(key));
    for (const [id, request] of running.current) {
      if (active.has(id)) continue;
      request.abort();
      running.current.delete(id);
      setResults(old => { const next = new Map(old); next.delete(id); return next; });
    }
    for (const id of active) {
      if (running.current.has(id)) continue;
      const controller = new AbortController();
      running.current.set(id, controller);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(22000)]);
      const check = async (): Promise<void> => {
        if (controller.signal.aborted) return;
        const result = await requestReview(id, signal).catch(() => "unknown" as const);
        if (controller.signal.aborted) return;
        if (result === "pending" && !signal.aborted) {
          setTimeout(() => void check(), 1250);
          return;
        }
        setResults(old => new Map(old).set(id, result === "pending" ? "unknown" : result));
      };
      void check();
    }
  }, [key]);
  return { results, waiting: ids.some(id => !results.has(id)) };
}

export function DraftReview({ result = "pending", file, remove, busy }: {
  result?: Review; file: string; remove: () => void; busy: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (result === "off" || result.length === 0) return null;
  if (result === "pending") return <span role="status" className="sp-review-wait">Vurderer …</span>;
  const unknown = result === "unknown";
  const title = unknown ? "Biletet vart ikkje vurdert" : result.join(" · ");
  return <>
    <button type="button" className="sp-image-warning" data-unknown={unknown} title={title}
      aria-label={`${title} – ${file}`} aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <span aria-hidden="true">{unknown ? "?" : "⚠"}</span>
    </button>
    {open && <Dialog open title={unknown ? title : "Sjekk biletet før du sender"} closeLabel="Lukk"
        onClose={() => setOpen(false)}>
      <p className="sp-review-file">{file}</p>
      {unknown ? <p>Vurder sjølv om du vil dele biletet. Du kan framleis sende meldinga.</p> : <>
        <ul>{result.map(label => <li key={label}>{label}</li>)}</ul>
        <p>Den automatiske vurderinga kan ta feil. Vil du behalde biletet i utkastet?</p>
      </>}
      <Button variant="secondary" disabled={busy} onClick={() => { setOpen(false); remove(); }}>Fjern biletet</Button>
      <Button variant="quiet" onClick={() => setOpen(false)}>Behald i utkastet</Button>
    </Dialog>}
  </>;
}
