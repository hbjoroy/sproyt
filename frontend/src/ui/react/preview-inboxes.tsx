import { messageExcerpt } from "../../message-excerpt";
import { Avatar, Button, Form, Row, Section, Status, TextField } from "@sproyt/ui/react";
import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "./icons";
import { ProfileAvatar } from "./profile-avatar";
import { useOperation } from "./use-operation";
import { DestinationPage } from "./workspace-page";
import { inboxCounts, approximateCount } from "./inbox-counts";
import inboxCss from "../preview-inboxes.css";
import type { Channel, Mention, UserTask } from "../../types";

export type PreviewInboxKind = "unread" | "mentions" | "tasks";

export interface PreviewInboxState {
  readonly channels: readonly Channel[];
  readonly mentions: readonly Mention[];
  readonly tasks: readonly UserTask[];
  readonly participantId: string | null;
  readonly circleNames: Readonly<Record<string, string>>;
  /** The other person or the group, never both ends of the conversation. */
  readonly directTitles?: Readonly<Record<string, string>>;
  readonly directoryReady?: boolean;
  readonly directoryError?: string;
  readonly mentionsReady?: boolean;
  readonly mentionsError?: string;
  readonly tasksReady?: boolean;
  readonly tasksError?: string;
}

export interface PreviewInboxHost {
  load(kind: "mentions" | "tasks"): Promise<void>;
  retryDirectory?(): void;
  markAllRead?(owner: string): Promise<void>;
  openChannel(channelId: string): void;
  openMentionSource(mention: Mention): void;
  openTaskSource(task: UserTask): void;
  markMentionRead(messageId: string): Promise<void>;
  createTask(input: Readonly<{ sourceMessageId: string; title: string; processLinkId: string | null }>): Promise<void>;
  setTaskDone(taskId: string, done: boolean): Promise<void>;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

const when = (value: string) => {
  const date = new Date(value), today = new Date(), yesterday = new Date(); yesterday.setDate(today.getDate() - 1);
  const time = date.toLocaleTimeString(["nn-NO", "nb-NO"], { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === today.toDateString() ? `i dag ${time}` : date.toDateString() === yesterday.toDateString() ? `i går ${time}`
    : `${date.toLocaleDateString(["nn-NO", "nb-NO"], { day: "numeric", month: "short", year: date.getFullYear() === today.getFullYear() ? undefined : "numeric" })} ${time}`;
};

function MentionRow({ mention, host, onTaskCreated, onOpenSource, context }: {
  readonly mention: Mention;
  readonly host: PreviewInboxHost;
  readonly onTaskCreated: () => void;
  readonly onOpenSource?: () => void;
  readonly context: string;
}) {
  const [editingTask, setEditingTask] = useState(false);
  const [title, setTitle] = useState(() => mention.message.body.replace(/@\S+/gu, "").replace(/\s+/gu, " ").trim());
  const [processLinkId, setProcessLinkId] = useState("");
  const [busy, setBusy] = useState<"read" | "task">();
  const [error, setError] = useState("");
  const run = async (kind: "read" | "task", action: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind); setError("");
    try { await action(); }
    catch (error) { setError(errorText(error)); }
    finally { setBusy(undefined); }
  };
  const sender = mention.message.sender_display_name;
  return <article className="sp-inbox-entry sp-inbox-mention" data-unread={!mention.read || undefined}>
    <span className="sp-people-face" aria-hidden="true"><ProfileAvatar person={mention.message.sender_id} fallback={<Avatar name={sender} />} /></span>
    <div className="sp-inbox-mention-body">
      <p className="sp-inbox-entry-meta"><strong>{sender}</strong> <time dateTime={mention.message.sent_at}>{when(mention.message.sent_at)}</time>{!mention.read && <span className="sp-new"> · Ny</span>}</p>
      <p className="sp-inbox-entry-meta">{context}</p>
      <p className="sp-inbox-excerpt">{messageExcerpt(mention.message.body)}</p>
      <div className="sp-inbox-entry-actions">
        <Button onClick={onOpenSource ?? (() => host.openMentionSource(mention))}>Opne meldinga</Button>
        <Button variant="quiet" aria-expanded={editingTask} onClick={() => setEditingTask(value => !value)}><Icon name="list-checks" />Lag oppgåve</Button>
      </div>
      {editingTask && <Form aria-label={`Ny oppgåve frå omtale i ${mention.channel_name}`} onSubmit={event => {
        event.preventDefault();
        const trimmed = title.trim();
        if (!trimmed) return;
        void run("task", async () => {
          await host.createTask({ sourceMessageId: mention.message.id, title: trimmed, processLinkId: processLinkId.trim() || null });
          setEditingTask(false); onTaskCreated();
        });
      }}>
        <TextField label="Kva skal gjerast?" value={title} maxLength={240} required autoFocus disabled={Boolean(busy)}
          onChange={event => setTitle(event.target.value)} />
        <details className="sp-inbox-process"><summary>Kople til ein prosess</summary>
          <TextField label="Heart-prosess-ID" value={processLinkId} disabled={Boolean(busy)}
            onChange={event => setProcessLinkId(event.target.value)} />
        </details>
        <div className="sp-form-actions"><Button type="submit" variant="primary" busy={busy === "task"} disabled={!title.trim()}>Lagre oppgåva</Button>
          <Button disabled={Boolean(busy)} onClick={() => setEditingTask(false)}>Avbryt</Button></div>
      </Form>}
      {error && <Status tone="error">{error}</Status>}
    </div>
    {!mention.read && <Button variant="symbol" className="sp-inbox-read" aria-label={`Marker omtalen frå ${sender} som lesen`} title="Marker som lesen" busy={busy === "read"}
      onClick={() => void run("read", () => host.markMentionRead(mention.message.id))}><Icon name="check" /></Button>}
  </article>;
}

function TaskRow({ task, host, onOpenSource, context }: { readonly task: UserTask; readonly host: PreviewInboxHost; readonly onOpenSource: () => void; readonly context: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = useId(), done = task.status === "done";
  return <article className="sp-inbox-entry" data-done={done || undefined}>
    <div className="sp-inbox-task">
      <label><input type="checkbox" checked={done} aria-label={task.title} aria-describedby={id} aria-busy={busy || undefined} onChange={() => {
        if (busy) return;
        setBusy(true); setError("");
        void host.setTaskDone(task.id, !done).catch(error => setError(errorText(error))).finally(() => setBusy(false));
      }} /><span><span className="sp-inbox-task-title">{task.title}</span>
        <small id={id}>{context}{task.process_link_id ? ` · Prosess ${task.process_link_id}` : ""}{done ? " · Ferdig" : ""}</small></span></label>
      <Button variant="symbol" aria-label={`Opne meldinga bak «${task.title}»`} title="Opne meldinga" onClick={onOpenSource}><Icon name="message-square" /></Button>
    </div>
    {error && <Status tone="error">{error}</Status>}
  </article>;
}

interface UnreadItem { readonly channel: Channel; readonly count: number }
/** Personal conversations first, then each circle, so it is clear where the messages wait. */
function unreadGroups(items: readonly UnreadItem[], circleNames: PreviewInboxState["circleNames"]) {
  const groups = new Map<string, { title: string; order: number; items: UnreadItem[] }>();
  for (const item of items) {
    const circle = item.channel.circle_id;
    const [key, title, order] = item.channel.is_direct ? ["direct", "Direktemeldingar", 0] as const : circle ? [circle, circleNames[circle] || "Vennekrets", 2] as const : ["shared", "Felles", 1] as const;
    const group = groups.get(key) ?? { title, order, items: [] };
    group.items.push(item); groups.set(key, group);
  }
  return [...groups].sort(([, a], [, b]) => a.order - b.order || a.title.localeCompare(b.title, "nb"));
}

/** React-owned personal inbox. It leaves the selected conversation mounted,
 * so channel and thread drafts, reading position and composer focus survive. */
export function PreviewInboxes({ state, host, activeKind, onNavigate, onBack }: {
  readonly state: PreviewInboxState;
  readonly host: PreviewInboxHost;
  readonly activeKind?: PreviewInboxKind | null;
  readonly onNavigate?: (kind: PreviewInboxKind) => void;
  readonly onBack?: () => void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const [localKind, setLocalKind] = useState<PreviewInboxKind>("unread");
  const controlled = activeKind !== undefined;
  const open = controlled ? activeKind !== null : localOpen;
  const kind = activeKind ?? localKind;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const latestHost = useRef(host); latestHost.current = host;
  const scope = `${state.participantId}:${open ? kind : "closed"}`;
  const currentScope = useRef({ key: scope, generation: 0 });
  if (currentScope.current.key !== scope) currentScope.current = { key: scope, generation: currentScope.current.generation + 1 };
  const generation = currentScope.current.generation;
  const focusKey = JSON.stringify([state.participantId, state.channels.map(channel =>
    [channel.id, channel.role, channel.kind, channel.circle_id]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);
  const focusScope = useRef({ key: focusKey, epoch: 0 });
  if (focusScope.current.key !== focusKey) focusScope.current = { key: focusKey, epoch: focusScope.current.epoch + 1 };
  const focusEpoch = focusScope.current.epoch;
  const activity = useRef(0);
  const suppressSourceReturn = useRef(false);
  const focusTicket = useRef<{ owner: string | null; generation: number; epoch: number; activity: number } | null>(null);
  const previousOpen = useRef({ owner: state.participantId, open, generation, epoch: focusEpoch });
  useEffect(() => {
    const interacted = () => { activity.current++; };
    document.addEventListener("pointerdown", interacted, true);
    document.addEventListener("keydown", interacted, true);
    return () => {
      document.removeEventListener("pointerdown", interacted, true);
      document.removeEventListener("keydown", interacted, true);
    };
  }, []);
  useEffect(() => {
    const previous = previousOpen.current;
    previousOpen.current = { owner: state.participantId, open, generation, epoch: focusEpoch };
    if (open || !previous.open || previous.owner !== state.participantId || previous.epoch !== focusEpoch) {
      focusTicket.current = null;
      suppressSourceReturn.current = false;
      return;
    }
    // Browser Back also closes the controlled page. Source navigation owns its
    // destination focus and deliberately opts out of this return path.
    const ticket = focusTicket.current ?? { owner: previous.owner, generation: previous.generation, epoch: previous.epoch, activity: activity.current };
    focusTicket.current = null;
    if (suppressSourceReturn.current) { suppressSourceReturn.current = false; return; }
    if (ticket.owner !== state.participantId || ticket.generation !== previous.generation || ticket.epoch !== focusEpoch) return;
    const frame = requestAnimationFrame(() => {
      const button = trigger.current;
      if (currentScope.current.generation !== generation || focusScope.current.epoch !== ticket.epoch
        || activity.current !== ticket.activity || !button?.isConnected || !button.getClientRects().length
        || document.querySelector("[data-workspace-page], dialog[open]")) return;
      const active = document.activeElement;
      // The header's gear is only its generic navigation fallback. A newly
      // focused composer or another visible control keeps the user's focus.
      if (active !== document.body && active instanceof HTMLElement && active.getClientRects().length
        && !active.matches(".sp-header-toggle")) return;
      button.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, state.participantId, generation, focusEpoch]);
  useEffect(() => {
    setError("");
    if (!open || kind === "unread") { setLoading(false); return; }
    let live = true;
    setLoading(true);
    void latestHost.current.load(kind).catch(error => {
      if (live) setError(errorText(error));
    }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [open, kind, attempt, state.participantId]);
  const unread = state.channels
    .map(channel => ({ channel, count: Math.max(0, channel.latest_sequence - channel.last_read_sequence) }))
    .filter(item => item.count > 0)
    .sort((left, right) => right.count - left.count);
  const unreadTotal = unread.reduce((total, item) => total + item.count, 0);
  const { mentionCount, taskCount } = inboxCounts(state.mentions, state.tasks);
  const mentionsReady = state.mentionsReady !== false && !state.mentionsError;
  const tasksReady = state.tasksReady !== false && !state.tasksError;
  const ready = kind === "unread" ? state.directoryReady !== false : kind === "mentions" ? mentionsReady : tasksReady;
  const stateError = kind === "unread" ? state.directoryError : kind === "mentions" ? state.mentionsError : state.tasksError;
  const previousReadiness = useRef({ owner: state.participantId, mentions: state.mentionsReady, tasks: state.tasksReady });
  useEffect(() => {
    const previous = previousReadiness.current;
    if (previous.owner === state.participantId && ((kind === "mentions" && previous.mentions === false && state.mentionsReady === true && !state.mentionsError)
      || (kind === "tasks" && previous.tasks === false && state.tasksReady === true && !state.tasksError))) setError("");
    previousReadiness.current = { owner: state.participantId, mentions: state.mentionsReady, tasks: state.tasksReady };
  }, [kind, state.participantId, state.mentionsReady, state.mentionsError, state.tasksReady, state.tasksError]);
  const visibleError = error || stateError;
  const waiting = !visibleError && (loading || !ready);
  const nameOf = (channel: Channel) => channel.is_direct ? state.directTitles?.[channel.id] || channel.name : `# ${channel.name}`;
  const contextFor = (channelId: string, name: string) => {
    const channel = state.channels.find(item => item.id === channelId);
    if (channel?.is_direct) return channel.direct_user_id ? "Direktemelding" : nameOf(channel);
    return `# ${name} · ${channel?.circle_id ? state.circleNames[channel.circle_id] || "Vennekrets" : "Felles"}`;
  };
  const marking = useOperation(() => () => currentScope.current.generation === generation);
  const select = (next: PreviewInboxKind) => {
    setLocalKind(next);
    if (!controlled) setLocalOpen(true);
    onNavigate?.(next);
  };
  const close = () => {
    if (currentScope.current.generation !== generation || focusScope.current.epoch !== focusEpoch) return;
    focusTicket.current = { owner: state.participantId, generation, epoch: focusEpoch, activity: activity.current };
    if (controlled) onBack?.(); else setLocalOpen(false);
  };
  // Source commands own their next route. Closing the old controlled route
  // afterwards would traverse history and undo the source navigation.
  const openSource = (action: () => void) => {
    focusTicket.current = null; suppressSourceReturn.current = true;
    action();
    if (!controlled) setLocalOpen(false);
  };
  return <>
    <style>{inboxCss}</style>
    <Button ref={trigger} variant="quiet" className="sp-inbox-trigger" data-has-items={mentionsReady && mentionCount > 0 || undefined} onClick={() => { if (!open) select(mentionsReady && mentionCount > 0 ? "mentions" : "unread"); }}
      aria-label={mentionsReady ? `Innboks, ${mentionCount} uleste omtalar` : "Innboks"} title={mentionsReady ? `Innboks: ${mentionCount} uleste omtalar` : "Innboks"}>
      <svg className="sp-inbox-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M4 4h16l2 10v6H2v-6L4 4Z"/><path d="M2 14h6l2 3h4l2-3h6"/></svg><span className="sp-inbox-label">Innboks</span>
      {mentionsReady && mentionCount > 0 && <span className="sp-badge" aria-hidden="true">{approximateCount(mentionCount)}</span>}
    </Button>
    <DestinationPage open={open} title="Innboks" closeLabel="Tilbake til samtalen" onClose={close}>
      {open && <>
      <nav className="sp-tabs" aria-label="Innboksvising">
        {([["unread", "Uleste", state.directoryReady !== false && !state.directoryError ? unreadTotal : 0], ["mentions", "Omtalar", mentionsReady ? mentionCount : 0],
          ["tasks", "Oppgåver", tasksReady ? taskCount : 0]] as const).map(([value, label, count]) =>
          <Button key={value} variant="quiet" aria-pressed={kind === value} onClick={() => select(value)}>{label}{count > 0 && <span className="sp-tab-count">{approximateCount(count)}</span>}</Button>)}
      </nav>
      {waiting && <p className="sp-help" role="status">Hentar {kind === "unread" ? "samtalane" : kind === "mentions" ? "omtalane" : "oppgåvene"} …</p>}
      {visibleError && <Status tone="error">{visibleError} {kind === "unread"
        ? host.retryDirectory && <Button onClick={() => host.retryDirectory?.()}>Prøv igjen</Button>
        : <Button disabled={loading} onClick={() => setAttempt(value => value + 1)}>Prøv igjen</Button>}</Status>}
      {!waiting && !visibleError && ready && kind === "unread" && <section aria-label="Uleste meldingar">
        {unread.length === 0 ? <div className="sp-inbox-empty"><h3>Alt er lese</h3><p>Du har ingen uleste meldingar akkurat no.</p></div> : <>
          <div className="sp-inbox-summary"><p>{unreadTotal} {unreadTotal === 1 ? "ulesen melding" : "uleste meldingar"} i {unread.length} {unread.length === 1 ? "samtale" : "samtalar"}</p>
            {host.markAllRead && state.participantId && <Button variant="quiet" busy={marking.busy}
              onClick={() => void marking.run(() => host.markAllRead!(state.participantId!))}><Icon name="check-check" />Marker alt som lese</Button>}</div>
          {marking.feedback}
          {unreadGroups(unread, state.circleNames).map(([key, group]) => <Section key={key} title={group.title}><div>
            {group.items.map(({ channel, count }) => <Row key={channel.id} className="sp-channel-item" label={channel.is_direct ? nameOf(channel) : channel.name}
              aria-label={`${nameOf(channel)}, ${count} ${count === 1 ? "ulesen melding" : "uleste meldingar"}`} detail={channel.latest_excerpt ? messageExcerpt(channel.latest_excerpt) : undefined}
              leading={<Icon name={channel.is_direct ? channel.direct_user_id ? "user" : "users" : channel.kind === "private" ? "lock" : "hash"} />}
              trailing={<span className="sp-badge" aria-hidden="true">{approximateCount(count)}</span>}
              onClick={() => openSource(() => host.openChannel(channel.id))} />)}</div></Section>)}
        </>}
      </section>}
      {!waiting && !visibleError && ready && kind === "mentions" && <section aria-label="Omtalar">
        {state.mentions.length === 0 ? <div className="sp-inbox-empty"><h3>Ingen omtalar</h3><p>Når nokon skriv @ og namnet ditt, kjem meldinga hit.</p></div>
          : state.mentions.map(mention => <MentionRow key={mention.message.id} mention={mention} host={host} context={contextFor(mention.message.channel_id, mention.channel_name)}
            onOpenSource={() => openSource(() => host.openMentionSource(mention))}
            onTaskCreated={() => { if (currentScope.current.generation === generation) select("tasks"); }} />)}
      </section>}
      {!waiting && !visibleError && ready && kind === "tasks" && <section aria-label="Oppgåver">
        {state.tasks.length === 0 ? <div className="sp-inbox-empty"><h3>Ingen oppgåver</h3><p>Du kan lage ei oppgåve av ei melding der nokon har nemnt deg.</p></div>
          : state.tasks.map(task => <TaskRow key={task.id} task={task} host={host} context={contextFor(task.channel_id, task.channel_name)}
            onOpenSource={() => openSource(() => host.openTaskSource(task))} />)}
      </section>}
      </>}
    </DestinationPage>
  </>;
}
