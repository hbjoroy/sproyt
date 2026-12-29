import { Button, Status } from "@sproyt/ui/react";
import { useEffect, useState } from "react";
import type { CircleEmojiStore } from "../../circle-emojis";
import { EmojiImage, useCircleEmojiSet } from "./circle-emoji";
import { EmojiWorkshop } from "./emoji-workshop";
import { DestinationPage } from "./workspace-page";

const most = 100;
const day = (value: string) => new Date(value).toLocaleDateString(["nn-NO", "nb-NO"], { day: "numeric", month: "short", year: "numeric" });

/** Everyone in the circle can see and make emojis here. Moderators remove any of them, and the others their own. */
export function CircleEmojisPage({ store, circleId, circleName, selfId, moderator, onClose }: {
  store: CircleEmojiStore; circleId: string; circleName: string; selfId: string; moderator: boolean; onClose(): void;
}) {
  const set = useCircleEmojiSet(store, circleId);
  const [making, setMaking] = useState(false);
  const [asking, setAsking] = useState("");
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => { void store.refresh(circleId, true); }, [store, circleId]);
  const remove = async (id: string, name: string) => {
    if (removing) return;
    setRemoving(true); setError(""); setNotice("");
    try { await store.remove(circleId, id); setAsking(""); setNotice(`:${name}: er fjerna.`); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Kunne ikkje fjerne emojien. Prøv igjen."); }
    finally { setRemoving(false); }
  };
  return <DestinationPage open title="Emojiar" closeLabel="Tilbake til kretsen" onClose={onClose}>
    <div className="sp-settings-page"><p className="sp-settings-scope">Krets / {circleName}</p>
      <p>Emojiar som alle i kretsen kan bruke i meldingar og reaksjonar. Alle kan lage nye.</p>
      <Button variant="primary" disabled={!set.ready || set.emojis.length >= most} onClick={() => { setNotice(""); setMaking(true); }}>Lag emoji</Button>
      {set.emojis.length >= most && <p className="sp-help">Kretsen har {most} emojiar, og det er det meste han kan ha. Fjern ein for å lage ein ny.</p>}
      {(error || set.error) && <Status tone="error">{error || set.error}{!error && <> <Button variant="quiet" onClick={() => void store.refresh(circleId, true)}>Prøv igjen</Button></>}</Status>}
      {notice && <Status>{notice}</Status>}
      {!set.ready && !set.error && <Status>Hentar emojiane …</Status>}
      {set.ready && !set.emojis.length && <p className="sp-empty">Kretsen har ingen eigne emojiar enno.</p>}
      {set.emojis.length > 0 && <ul className="sp-person-list" aria-label="Emojiane til kretsen">{set.emojis.map(item => <li className="sp-person sp-circle-emoji" key={item.id}>
        <EmojiImage image={item.image} name={item.name} size={36} />
        <div className="sp-person-info">:{item.name}:<small>{item.createdBy === selfId ? "Laga av deg" : item.createdByName ? `Laga av ${item.createdByName}` : "Laga av ein tidlegare brukar"} · {day(item.createdAt)}{item.words && <><br />{item.words}</>}</small></div>
        {(moderator || item.createdBy === selfId) && asking !== item.id && <div className="sp-person-actions">
          <Button variant="quiet" aria-label={`Fjern :${item.name}:`} onClick={() => { setAsking(item.id); setError(""); setNotice(""); }}>Fjern</Button></div>}
        {asking === item.id && <div className="sp-circle-emoji-ask" role="group" aria-label={`Fjerne :${item.name}:?`}>
          <p>Fjerne emojien for alle i kretsen? Der han er brukt, står det :{item.name}: i staden.</p>
          <div className="sp-form-actions"><Button variant="danger" autoFocus busy={removing} onClick={() => void remove(item.id, item.name)}>Ja, fjern</Button><Button variant="quiet" disabled={removing} onClick={() => setAsking("")}>Avbryt</Button></div>
        </div>}
      </li>)}</ul>}
    </div>
    {making && <EmojiWorkshop store={store} circleId={circleId} circleName={circleName} onClose={() => setMaking(false)} onDone={emoji => setNotice(`${emoji} er klar til bruk.`)} />}
  </DestinationPage>;
}
