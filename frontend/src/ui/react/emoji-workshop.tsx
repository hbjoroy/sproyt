import { Button, CheckField, Dialog, Form, Status, TextField } from "@sproyt/ui/react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { drawingAddress, tidyEmojiName, validEmojiName, type CircleEmojiStore } from "../../circle-emojis";
import { logoTypes, readLogo, type Logo } from "../../emoji-image";
import { traceEmoji, type Trace } from "../../emoji-trace";
import { useCircleEmojiSet } from "./circle-emoji";

const details = ["Enkelt", "Vanleg", "Fint"] as const;
const mostColours = 8;
const failed = (cause: unknown) => cause instanceof Error ? cause.message : "Noko gjekk gale. Prøv igjen.";

function Slider({ label, value, text, min, max, onChange }: { label: string; value: number; text: string; min: number; max: number; onChange(value: number): void }) {
  const id = useId();
  return <div className="sp-emoji-slider"><label className="sp-label" htmlFor={id}>{label}</label><output htmlFor={id}>{text}</output>
    <input id={id} type="range" min={min} max={max} step={1} value={value} aria-valuetext={text} onChange={event => onChange(Number(event.target.value))} /></div>;
}

/** The emoji where it will be used: in a line of text and in a reaction, on light and on dark. */
function Preview({ image, busy }: { image: string; busy: boolean }) {
  return <div className="sp-emoji-preview" aria-busy={busy || undefined} role="img" aria-label="Slik blir emojien, stor og i ei melding, på lys og mørk bakgrunn">
    {(["light", "dark"] as const).map(tone => <div key={tone} data-tone={tone}>
      <img src={image} width={88} height={88} alt="" />
      <span className="sp-emoji-preview-line">Fint! <img src={image} width={20} height={20} alt="" /></span>
      <span className="sp-emoji-preview-reaction"><img src={image} width={18} height={18} alt="" /> 3</span>
    </div>)}
  </div>;
}

/**
 * Makes an emoji for a circle from a logo. The logo is traced here in the browser and is not sent anywhere.
 * Santorini sees it only when someone presses one of the buttons that say so.
 */
export function EmojiWorkshop({ store, circleId, circleName, onDone, onClose }: {
  store: CircleEmojiStore; circleId: string; circleName: string; onDone?: (emoji: string) => void; onClose(): void;
}) {
  const set = useCircleEmojiSet(store, circleId);
  const before = useRef(document.activeElement), made = useRef(""), done = useRef(onDone);
  // The new emoji is handed over once this dialog is gone, so the message field can take the focus.
  useEffect(() => () => {
    if (before.current instanceof HTMLElement && before.current.isConnected) before.current.focus({ preventScroll: true });
    if (made.current) done.current?.(made.current);
  }, []);
  const [logo, setLogo] = useState<Logo>();
  const [symbolOnly, setSymbolOnly] = useState(true);
  const [colours, setColours] = useState<number>();
  const [detail, setDetail] = useState(1);
  const [rim, setRim] = useState<boolean>();
  const [trace, setTrace] = useState<Trace | null>();
  const [drawing, setDrawing] = useState<string>();
  const [chosen, setChosen] = useState<"trace" | "drawing">("trace");
  const [name, setName] = useState("");
  const [words, setWords] = useState("");
  const [shared, setShared] = useState(false);
  const [busy, setBusy] = useState<"read" | "draw" | "name" | "save">();
  const [error, setError] = useState("");
  const [nameError, setNameError] = useState("");
  const [over, setOver] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const work = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => work.current?.abort(), []);

  // A picture shown until the new one is ready keeps the dialog still while a slider moves.
  useEffect(() => {
    if (!logo) return;
    const timer = window.setTimeout(() => {
      try { setTrace(traceEmoji(logo.pixels(symbolOnly && logo.symbol), { colours, calm: (2 - detail) as 0 | 1 | 2, rim })); }
      catch (cause) { setTrace(null); setError(failed(cause)); }
    }, trace ? 60 : 0);
    return () => window.clearTimeout(timer);
  }, [logo, symbolOnly, colours, detail, rim]);

  const run = async (what: NonNullable<typeof busy>, action: (signal: AbortSignal) => Promise<void>) => {
    if (busy) return;
    const controller = work.current = new AbortController();
    setBusy(what); setError("");
    try { await action(controller.signal); }
    catch (cause) { if (!controller.signal.aborted) setError(failed(cause)); }
    finally { if (work.current === controller) { work.current = undefined; setBusy(undefined); } }
  };
  const stop = () => { work.current?.abort(); work.current = undefined; setBusy(undefined); };
  const choose = (files: FileList | null | undefined) => {
    const picked = files?.[0];
    if (picked) void run("read", async signal => {
      const next = await readLogo(picked);
      if (signal.aborted) return;
      setLogo(next); setTrace(undefined); setDrawing(undefined); setChosen("trace"); setSymbolOnly(true); setColours(undefined); setDetail(1); setRim(undefined);
      setName(before => before || tidyEmojiName(next.name).replace(/[-_]+$/u, "")); setNameError("");
    });
  };
  const svg = chosen === "drawing" ? drawing : trace?.svg;
  const save = () => {
    if (!svg) return;
    const wanted = tidyEmojiName(name).replace(/[-_]+$/u, "");
    setName(wanted);
    if (!validEmojiName(wanted)) { setNameError("Namnet må ha 2–24 teikn og byrje med ein bokstav."); return; }
    if (set.emojis.some(item => item.name === wanted)) { setNameError(`Det finst alt ein emoji som heiter :${wanted}:. Vel eit anna namn.`); return; }
    setNameError("");
    void run("save", async signal => {
      const saved = await store.create(circleId, wanted, words.trim(), svg, shared);
      if (signal.aborted) return;
      made.current = `:${saved.name}:`; onClose();
    });
  };
  const symbol = symbolOnly && Boolean(logo?.symbol);
  const drop = {
    onDragOver: (event: React.DragEvent) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setOver(true); } },
    onDragLeave: () => setOver(false),
    onDrop: (event: React.DragEvent) => { event.preventDefault(); setOver(false); choose(event.dataTransfer.files); },
    onPaste: (event: React.ClipboardEvent) => { if (event.clipboardData.files.length) { event.preventDefault(); choose(event.clipboardData.files); } }
  };
  const picker = <input ref={file} type="file" hidden accept={logoTypes} aria-label="Vel logo" onChange={event => { choose(event.target.files); event.target.value = ""; }} />;
  let body: ReactNode;
  if (!logo) body = <div className="sp-emoji-drop" data-over={over || undefined}>
    <p className="sp-emoji-drop-hint">Dra ein logo hit, lim inn eit bilete, eller vel ei fil.</p>
    <Button variant="primary" busy={busy === "read"} onClick={() => file.current?.click()}>{busy === "read" ? "Opnar …" : "Vel logo"}</Button>
    <p className="sp-help">PNG, JPEG, WebP, GIF eller SVG. Enkle logoar med få fargar blir finast. Logoen blir teikna om her på eininga di. Berre den ferdige emojien blir lagra.</p>
  </div>;
  else body = <Form onSubmit={event => { event.preventDefault(); save(); }}>
    {svg ? <Preview image={drawingAddress(svg)} busy={busy === "draw"} />
      : trace === null && <Status tone="error">Fann ikkje noko å teikne i dette biletet. Prøv ein annan logo.</Status>}
    {drawing && <div className="sp-emoji-versions" role="radiogroup" aria-label="Vel teikning">
      {([["trace", "Rett frå logoen"], ["drawing", "Teikna av Santorini"]] as const).map(([value, label]) => <label key={value} className="sp-radio">
        <input type="radio" name="emoji-version" checked={chosen === value} disabled={value === "trace" && !trace} onChange={() => setChosen(value)} />{label}</label>)}
    </div>}
    {chosen === "trace" && trace && <div className="sp-emoji-settings">
      <Slider label="Fargar" min={1} max={mostColours} value={colours ?? trace.colours} text={String(trace.colours)} onChange={setColours} />
      <Slider label="Detaljar" min={0} max={2} value={detail} text={details[detail]!} onChange={setDetail} />
      {logo.symbol && <CheckField label="Berre symbolet, utan namnet ved sida av" checked={symbolOnly} onChange={event => setSymbolOnly(event.target.checked)} />}
      <CheckField label="Kant rundt, så han syner på lys og mørk botn" checked={trace.rim} onChange={event => setRim(event.target.checked)} />
      {trace.rough && <p className="sp-help">Logoen har mange fargar eller overgangar, så teikninga er forenkla.{colours === undefined ? "" : " Prøv fleire fargar."}</p>}
    </div>}
    <div className="sp-form-actions">
      <Button variant="quiet" disabled={Boolean(busy)} onClick={() => file.current?.click()}>Byt logo</Button>
      {set.assistant && (busy === "draw" ? <Button variant="quiet" onClick={stop}>Avbryt teikninga</Button>
        : <Button variant="quiet" disabled={Boolean(busy)} onClick={() => void run("draw", async signal => {
          const next = await store.draw(circleId, await logo.picture(symbol), signal);
          setDrawing(next); setChosen("drawing");
        })}>{drawing ? "La Santorini prøve igjen" : "La Santorini teikne"}</Button>)}
    </div>
    {set.assistant && !drawing && busy !== "draw" && <p className="sp-help">Logoen blir send til Santorini berre når du trykkjer på ein av Santorini-knappane.</p>}
    {busy === "draw" && <Status>Santorini teiknar. Det kan ta opp til eitt minutt.</Status>}
    <TextField label="Namn" value={name} maxLength={40} autoCapitalize="none" autoCorrect="off" spellCheck={false} required
      hint={`Skriv :${tidyEmojiName(name) || "namn"}: i ei melding for å bruke emojien.`} error={nameError || undefined}
      onChange={event => { setName(event.target.value); setNameError(""); }} />
    <TextField label="Søkjeord" value={words} maxLength={160} hint="Frivillig. Til dømes: tur fjell laget" onChange={event => setWords(event.target.value)} />
    {set.assistant && <Button variant="quiet" busy={busy === "name"} disabled={Boolean(busy)} onClick={() => void run("name", async signal => {
      const idea = await store.suggest(circleId, await logo.picture(symbol), signal);
      setName(idea.name); setWords(idea.words); setNameError("");
    })}>{busy === "name" ? "Santorini ser på logoen …" : "La Santorini føreslå namn og søkjeord"}</Button>}
    <CheckField label="Gjer tilgjengeleg for alle kretsar" checked={shared} onChange={event => setShared(event.target.checked)}
      hint="Då kan alle i Sprøyt bruke han, òg i Felles og i direktemeldingar. Dei ser ikkje kven som har laga han, eller kva krets han kjem frå." />
    <div className="sp-form-actions"><Button type="submit" variant="primary" disabled={!svg || Boolean(busy)} busy={busy === "save"}>Lagre emoji</Button></div>
  </Form>;
  return <Dialog open title={`Lag emoji til ${circleName}`} closeLabel="Lukk" onClose={onClose}>
    <div className="sp-emoji-workshop" {...drop}>{picker}{error && <Status tone="error">{error}</Status>}{body}</div>
  </Dialog>;
}
