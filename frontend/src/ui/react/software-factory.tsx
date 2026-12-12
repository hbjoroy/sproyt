import { Button, Status } from "@sproyt/ui/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { HttpError } from "../../api";
import { FactoryJournal, sameFactoryAnswer, type FactoryAnswer, type FactoryCommand, type FactoryEntry, type FactoryTask, type SoftwareFactoryApi } from "../../software-factory";

type Props = { api: SoftwareFactoryApi; owner: string; channelId?: string; admitted: () => boolean; canOpenOrigin?: (id: string) => boolean; onAvailability?: (available: boolean | null) => void };
const journal = () => new FactoryJournal(window.localStorage);

function TaskForm({ api, owner, task: initial, admitted, onCompleted }: {
  api: SoftwareFactoryApi; owner: string; task: FactoryTask; admitted: () => boolean; onCompleted: () => void;
}) {
  const [task, setTask] = useState(initial);
  const [pending, setPending] = useState<FactoryCommand | null>(null);
  const [outcome, setOutcome] = useState<FactoryAnswer["outcome"]>("done");
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [denied, setDenied] = useState(false);
  const [storageReady, setStorageReady] = useState(false);
  const admission = useRef(admitted); admission.current = admitted;
  const mounted = useRef(true);
  useEffect(() => { setTask(initial); }, [initial]);
  useEffect(() => {
    mounted.current = true;
    try {
      const command = journal().read(owner, initial.process_link_id, initial.id);
      if (command) { setPending(command); setOutcome(command.result.outcome); setAnswer(command.result.answer); }
      setStorageReady(true);
    } catch { setError("Kunne ikkje lese det lagra svaret. Ingen nye svar blir sende før lokal lagring er tilgjengeleg."); }
    return () => { mounted.current = false; };
  }, [owner, initial.process_link_id, initial.id]);
  const live = () => mounted.current && admission.current();
  async function submit() {
    setBusy(true); setError("");
    let command: FactoryCommand;
    try {
      command = journal().prepare(owner, task.process_link_id, task.id, { outcome, answer });
    } catch {
      setError("Svaret er for langt eller kunne ikkje lagrast her. Ingen nye svar vart sende. Ta vare på teksten og prøv igjen.");
      setBusy(false);
      return;
    }
    setPending(command);
    try {
      // Persist before sending. Retain the same payload and key on every retry.
      const result = await api.complete(owner, task.process_link_id, task.id, command, live);
      if (!live()) return;
      journal().acknowledge(owner, result);
      setTask(result); setPending(null); onCompleted();
    } catch (cause) {
      if (!live()) return;
      if (cause instanceof HttpError && [401, 403, 404].includes(cause.status)) {
        setDenied(true); setError("Du har ikkje lenger tilgang til å svare. Det lagra svaret er bevart.");
      } else setError("Svaret er ikkje stadfesta. Det er bevart her; prøv same svar igjen for å avklare utfallet.");
    } finally { if (live()) setBusy(false); }
  }
  if (denied) return <Status tone="error">{error}</Status>;
  return <div className="sp-factory-task">
    <p style={{ whiteSpace: "pre-wrap" }}>{task.instructions}</p>
    <ul>{task.criteria.map((criterion, i) => <li key={i}>{criterion}</li>)}</ul>
    {task.status === "completed" ? !storageReady ? <Status>Avklarar det lagra svaret …</Status>
      : pending && !sameFactoryAnswer(task.accepted_result, pending.result)
        ? <><Status tone="error">Oppgåva er fullført med eit anna svar. Ditt lagra svar er ikkje stadfesta og er bevart. Avklar dette i Programvarefabrikk-kanalen.</Status>
          <p>Registrert resultat: {task.accepted_result?.outcome === "done" ? "Utført" : "Meir arbeid"}</p><p>{task.accepted_result?.answer}</p>
          <p>Ditt lagra svar: {pending.result.answer}</p></>
        : <Status>Svaret er stadfesta. Agentarbeidet tek over.</Status>
      : !task.can_complete ? <Status>Oppgåva kan ikkje svarast på no. Prosess: {task.process_status}.</Status>
      : <form onSubmit={event => { event.preventDefault(); if (!busy && storageReady) void submit(); }}>
        <label>Resultat<select value={outcome} disabled={busy || !!pending} onChange={event => setOutcome(event.currentTarget.value as FactoryAnswer["outcome"])}>
          <option value="done">Mi oppgåve er utført</option><option value="needs-more-work">Agenten må arbeide vidare</option>
        </select></label>
        <label>Svaret ditt<textarea rows={4} required maxLength={8192} value={answer} disabled={busy || !!pending}
          onChange={event => setAnswer(event.currentTarget.value)} /></label>
        {pending && <Status>Dette svaret ventar på stadfesting. Ved nytt forsøk sender vi nøyaktig same svar.</Status>}
        <Button type="submit" disabled={busy || !storageReady || !answer.trim()}>{busy ? "Avklarar svaret …" : pending ? "Avklar lagra svar" : "Send svaret mitt"}</Button>
      </form>}
    {error && <Status tone="error">{error}</Status>}
  </div>;
}

// Kept inside Mine oppgåver, but fetched independently: a Heart outage must not
// hide other task families or reuse their message-based pagination cursor.
export function FactoryTasks({ api, owner, channelId, admitted, canOpenOrigin, onAvailability }: Props) {
  const [entries, setEntries] = useState<readonly FactoryEntry[]>([]);
  const entriesRef = useRef<readonly FactoryEntry[]>([]);
  const [recoveries, setRecoveries] = useState<readonly FactoryTask[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [announcement, setAnnouncement] = useState("");
  const request = useRef<AbortController | null>(null);
  const admission = useRef(admitted); admission.current = admitted;
  const reload = useCallback(async (after: string | null) => {
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    const live = () => !controller.signal.aborted && admission.current();
    setBusy(true); setError("");
    try {
      const page = await api.tasks(owner, channelId, after, controller.signal, live);
      if (!live()) return;
      const available = after ? [...new Map([...entriesRef.current, ...page.tasks].map(e => [e.task.id, e])).values()] : page.tasks;
      entriesRef.current = available;
      setEntries(available);
      setCursor(page.next_cursor);
      // A committed completion disappears from the queue. Its journal remains
      // discoverable across reload until the exact accepted result is observed.
      const recovered: FactoryTask[] = [];
      for (const key of journal().pending(owner)) {
        let task: FactoryTask;
        try { task = await api.task(owner, key.link, key.task, controller.signal, live); }
        catch (cause) {
          if (cause instanceof HttpError && [403, 404].includes(cause.status)) {
            if (live()) setError("Eit lagra svar høyrer til ei oppgåve du ikkje lenger har tilgang til. Svaret er bevart.");
            continue;
          }
          throw cause;
        }
        if (!live()) return;
        if (journal().acknowledge(owner, task)) { setAnnouncement("Det lagra svaret er stadfesta."); continue; }
        // Task reads enforce current channel rights. Show recovery only in the
        // personal inbox; channel lists only show their own scoped entries.
        if (!channelId && !available.some(e => e.task.id === task.id)) recovered.push(task);
      }
      if (live()) setRecoveries(recovered);
    } catch (cause) {
      if (!live()) return;
      if (cause instanceof HttpError && [401, 403, 404].includes(cause.status)) { entriesRef.current=[];setEntries([]); setRecoveries([]); }
      setError("Kunne ikkje avklare oppgåvene frå Programvarefabrikken. Lagra svar er bevarte.");
    } finally { if (live()) setBusy(false); }
  }, [api, owner, channelId]);
  useEffect(() => { void reload(null); return () => request.current?.abort(); }, [reload, revision]);
  const completed = () => { setAnnouncement("Svaret er stadfesta. Agentarbeidet tek over."); setRevision(v => v + 1); };
  const visible = entries.filter(e => canOpenOrigin?.(e.channel_id) ?? true);
  useEffect(() => {
    onAvailability?.(visible.length || recoveries.length ? true : busy || error || cursor ? null : false);
  }, [onAvailability, visible.length, recoveries.length, busy, error, cursor]);
  return <div className="sp-factory-inbox">
    <h3>Programvarefabrikken</h3>
    <div role="status">{announcement}</div>
    {busy && <Status>Hentar fabrikkoppgåver …</Status>}
    {error && <Status tone="error">{error}</Status>}
    {!busy && !error && !visible.length && !recoveries.length && !cursor && <p>Ingen opne fabrikkoppgåver.</p>}
    <ul className="sp-channel-work-tasks">{visible.map(entry => <li key={entry.task.id}>
      <details className="sp-channel-work-task"><summary><strong>{entry.task.title}</strong><small>{entry.circle_name} · # {entry.channel_name}</small></summary>
        <div className="sp-channel-work-task-body"><TaskForm api={api} owner={owner} task={entry.task} admitted={admitted} onCompleted={completed} /></div>
      </details>
    </li>)}</ul>
    {recoveries.map(task => <details key={task.id} className="sp-channel-work-task"><summary>Avklar lagra svar: {task.title}</summary>
      <div className="sp-channel-work-task-body"><TaskForm api={api} owner={owner} task={task} admitted={admitted} onCompleted={completed} /></div>
    </details>)}
    <Button variant="quiet" disabled={busy} onClick={() => void reload(null)}>Oppdater fabrikkoppgåver</Button>
    {cursor && !error && <Button variant="quiet" disabled={busy} onClick={() => void reload(cursor)}>Vis fleire fabrikkoppgåver</Button>}
  </div>;
}
