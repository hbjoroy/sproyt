import { Avatar, Button, FileField, Form, SelectField, Status } from "@sproyt/ui/react";
import { useEffect, useState, type ReactNode } from "react";
import { avatarChanged, ProfileAvatar } from "./profile-avatar";

export type AvatarStyle = "pencil" | "comic" | "oil";
export type AvatarDraft = { id: string; state: string; preview?: string };
export interface AvatarActions {
  current(owner: string, signal: AbortSignal): Promise<AvatarDraft | null>;
  generate(owner: string, photo: File, style: AvatarStyle, request: string): Promise<AvatarDraft>;
  retry(owner: string, job: string): Promise<AvatarDraft>;
  review(owner: string, job: string, approve: boolean): Promise<void>;
}

/** `children` is who the portrait belongs to. The form stays out of the way until somebody wants a new portrait. */
export function AvatarEditor({ owner, name, actions, children }: { owner: string; name: string; actions: AvatarActions; children?: ReactNode }) {
  const [opened, setOpened] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [style, setStyle] = useState<AvatarStyle>("pencil");
  const [draft, setDraft] = useState<AvatarDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [previewLoaded, setPreviewLoaded] = useState("");
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [request, setRequest] = useState(() => crypto.randomUUID());
  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let delay = 3000;
    let timer: number;
    async function check() {
      try {
        const candidate = await actions.current(owner, controller.signal);
        if (controller.signal.aborted) return;
        setDraft(candidate);
        setReadError("");
        delay = 3000;
        if (candidate && !["ready", "failed"].includes(candidate.state)) timer = window.setTimeout(check, 3000);
      } catch (cause) {
        if (!controller.signal.aborted) {
          setReadError(cause instanceof Error ? cause.message : "Fekk ikkje kontakt med portrettenesta.");
          timer = window.setTimeout(check, delay);
          delay = Math.min(delay * 2, 30000);
        }
      } finally { if (!controller.signal.aborted) setChecking(false); }
    }
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [owner, actions, refresh, busy]);

  async function generate() {
    if (!file || busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const candidate = await actions.generate(owner, file, style, request);
      setDraft(candidate); setFile(null); setRefresh(value => value + 1);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Kunne ikkje lage portrettet."); }
    finally { setBusy(false); }
  }

  async function retry() {
    if (!draft || busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const next = await actions.retry(owner, draft.id);
      setPreviewLoaded(""); setDraft(next);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Kunne ikkje lage ein ny variant."); }
    finally { setBusy(false); }
  }

  async function review(approve: boolean) {
    if (!draft || busy) return;
    setBusy(true); setError("");
    try {
      await actions.review(owner, draft.id, approve);
      if (approve) avatarChanged(owner, draft.id);
      setNotice(approve ? "Portrettet er i bruk." : "Utkastet er forkasta.");
      setDraft(null); setFile(null); setOpened(false); setRequest(crypto.randomUUID());
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Kunne ikkje lagre valet."); }
    finally { setBusy(false); }
  }

  const open = opened || Boolean(draft);
  return <section className="sp-avatar-editor" aria-label="Portrett">
    <div className="sp-profile-intro">
      <ProfileAvatar person={owner} fallback={<Avatar name={name} />} />{children}
      {!draft && <Button aria-expanded={open} onClick={() => { setOpened(value => !value); setError(""); }}>{open ? "Avbryt" : "Lag nytt portrett"}</Button>}
    </div>
    {open && !draft && <Form className="sp-avatar-form" onSubmit={event => { event.preventDefault(); void generate(); }}>
      <p className="sp-help">Vel eit tydeleg foto teke framanfrå. Santorini teiknar det om, og du ser resultatet før nokon andre gjer det.</p>
      <FileField label="Foto av deg sjølv" accept="image/jpeg,image/png,image/webp" disabled={busy || checking}
        onChange={event => { setFile(event.target.files?.[0] ?? null); setRequest(crypto.randomUUID()); setError(""); setNotice(""); }} />
      <SelectField label="Stil" value={style} disabled={busy} onChange={event => { setStyle(event.target.value as AvatarStyle); setRequest(crypto.randomUUID()); }}>
        <option value="pencil">Fargeblyant</option><option value="comic">Teikneserie</option><option value="oil">Oljemåleri</option>
      </SelectField>
      <div className="sp-form-actions"><Button type="submit" variant="primary" busy={busy} disabled={!file || busy || checking}>Teikn portrettet</Button></div>
    </Form>}
    {draft?.state === "ready" && draft.preview && <img key={draft.id + ":" + refresh} className="sp-avatar-preview" src={draft.preview} alt="Førehandsvising av det nye portrettet"
      onLoad={() => setPreviewLoaded(draft.id)} onError={() => { setPreviewLoaded(""); setError("Kunne ikkje vise førehandsvisinga."); }} />}
    {draft?.state === "failed" && <Status tone="error">Portrettet kunne ikkje lagast. Prøv igjen med same foto og stil.</Status>}
    {draft && !["ready", "failed"].includes(draft.state) && <Status>Teiknar portrettet …</Status>}
    {draft && ["ready", "failed"].includes(draft.state) && <div className="sp-form-actions">
      {draft.state === "ready" && draft.preview && <Button variant="primary" disabled={busy || previewLoaded !== draft.id} onClick={() => void review(true)}>Bruk portrettet</Button>}
      <Button disabled={busy} onClick={() => void retry()}>Teikn på nytt</Button>
      <Button variant="quiet" disabled={busy} onClick={() => void review(false)}>Forkast</Button>
    </div>}
    {open && (error || readError) && <Status tone="error">{error || readError} <Button variant="quiet" disabled={busy} onClick={() => { setError(""); setRefresh(value => value + 1); }}>Prøv igjen</Button></Status>}
    {notice && <Status>{notice}</Status>}
  </section>;
}
