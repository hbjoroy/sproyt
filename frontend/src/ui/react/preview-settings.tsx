import { Avatar, Button, CheckField, Dialog, Form, Section, SelectField, Status, TextField } from "@sproyt/ui/react";
import { statusEnd, statusEndLabel, type StatusLength } from "../../profile-status";
import type { PersonalEmoji } from "../../personal-emoji";
import { AvatarEditor, type AvatarActions } from "./avatar-editor";
import { openEmojiPicker } from "./emoji-picker";
import { Icon } from "./icons";
import { ProfileAvatar } from "./profile-avatar";
import { DestinationPage } from "./workspace-page";
import { useEffect, useId, useRef, useState } from "react";
import type { NotificationPreferences, NotificationSettings } from "../../api";
import type { UserProfile } from "../../types";
import type { SavedStatus } from "../../saved-statuses";
import type { NotificationGroup } from "../../application/conversation-snapshot";
import { ChannelNotificationList } from "./channel-bell";

export interface PreviewSettingsHost {
  readonly avatars?: AvatarActions;
  readonly emoji?: PersonalEmoji;
  profile(): UserProfile | undefined;
  profileFor?(userId: string): UserProfile | undefined;
  saveName(name: string): Promise<void>;
  saveStatus(text: string, emoji: string, expiresAt: string | null): Promise<void>;
  loadStatuses(): Promise<readonly SavedStatus[]>;
  removeStatus(status: Pick<SavedStatus, "text" | "emoji">): Promise<void>;
  loadNotifications(): Promise<NotificationSettings>;
  saveNotifications(preferences: NotificationPreferences): Promise<void>;
  enablePush(publicKey: string): Promise<void>;
  /** Whether the account's push subscription for this browser exists on the server. */
  deviceRegistered(): Promise<boolean>;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

const statusName = (status: Pick<SavedStatus, "text" | "emoji">) => [status.emoji, status.text].filter(Boolean).join(" ");

/** The statuses this person has used before, most used first. Choosing one only fills in the form. */
function SavedStatusChoices({ host, ownerId, busy, revision, onChoose }: {
  host: PreviewSettingsHost; ownerId: string; busy: boolean; revision: number;
  onChoose(status: SavedStatus): void;
}) {
  const latestHost = useRef(host); latestHost.current = host;
  const [items, setItems] = useState<readonly SavedStatus[]>([]);
  const [removing, setRemoving] = useState(false);
  const [tidying, setTidying] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setError("");
    void latestHost.current.loadStatuses().then(items => { if (!cancelled) setItems(items); },
      error => { if (!cancelled) setError(errorText(error)); });
    return () => { cancelled = true; };
  }, [ownerId, revision, attempt]);
  async function remove(status: SavedStatus) {
    setRemoving(true); setError("");
    try { await latestHost.current.removeStatus(status); setItems(current => current.filter(item => item !== status)); }
    catch (error) { setError(errorText(error)); }
    finally { setRemoving(false); }
  }
  if (error) return <Status tone="error">{error} <Button variant="quiet" disabled={busy || removing} onClick={() => setAttempt(value => value + 1)}>Prøv igjen</Button></Status>;
  if (!items.length) return null;
  return <div className="sp-status-choices" role="group" aria-label="Tidlegare statusar">
    <ul>{(tidying ? items : items.slice(0, 6)).map(status => {
      const label = statusName(status);
      return <li key={JSON.stringify([status.emoji, status.text])}>
        <button type="button" className="sp-status-choice" disabled={busy || removing} onClick={() => tidying ? void remove(status) : onChoose(status)}
          aria-label={`${tidying ? "Gløym" : "Bruk"} status: ${label}`} title={label}>
          <span>{label}</span>{tidying && <span aria-hidden="true">×</span>}</button>
      </li>;
    })}</ul>
    <Button variant="quiet" disabled={busy || removing} onClick={() => setTidying(value => !value)}>{tidying ? "Ferdig" : "Rydd i statusane"}</Button>
  </div>;
}

const lengths: readonly { value: StatusLength; label: string }[] = [
  { value: "open", label: "Når eg tek han bort sjølv" }, { value: "hour", label: "Om ein time" }, { value: "four-hours", label: "Om fire timar" },
  { value: "today", label: "Ved midnatt" }, { value: "week", label: "Om ei veke" }
];

/** `statusOnly` is the quick way in from your own status in the conversation. */
export function PreviewProfile({ host, statusOnly = false }: { host: PreviewSettingsHost; statusOnly?: boolean }) {
  const profile = host.profile();
  const [name, setName] = useState(profile?.display_name ?? "");
  const [text, setText] = useState(profile?.status_text ?? "");
  const [emoji, setEmoji] = useState(profile?.status_emoji ?? "");
  // A status that already has an end keeps it until another one is chosen.
  const [length, setLength] = useState<StatusLength | "keep">(profile?.status_expires_at ? "keep" : "open");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [statusRevision, setStatusRevision] = useState(0);
  const initialized = useRef(Boolean(profile));
  const statusField = useRef<HTMLInputElement>(null);
  const closeEmoji = useRef<(() => void) | null>(null);
  useEffect(() => () => closeEmoji.current?.(), []);
  useEffect(() => {
    if (!statusOnly || !profile) return;
    // React autofocus runs before the native dialog becomes modal.
    const frame = requestAnimationFrame(() => statusField.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [statusOnly, Boolean(profile)]);
  useEffect(() => {
    if (!initialized.current && profile) {
      initialized.current = true;
      setName(profile.display_name); setText(profile.status_text); setEmoji(profile.status_emoji);
      setLength(profile.status_expires_at ? "keep" : "open");
    }
  }, [profile]);
  async function run(action: () => Promise<void>, message: string) {
    if (busy) return;
    setBusy(true); setError(""); setNotice("");
    try { await action(); setNotice(message); }
    catch (error) { setError(errorText(error)); }
    finally { setBusy(false); }
  }
  if (!profile) return <Status>Profilen blir lasta. Lukk og opne innstillingane igjen om det tek lang tid.</Status>;
  const ends = profile.status_expires_at;
  const changed = () => { setNotice(""); setError(""); };
  async function save() {
    if (!profile) return;
    if (!statusOnly && name.trim() !== profile.display_name) await host.saveName(name.trim());
    const until = !text.trim() && !emoji ? null : length === "keep" ? ends : statusEnd(length);
    if (text !== profile.status_text || emoji !== profile.status_emoji || until !== ends) {
      await host.saveStatus(text, emoji, until);
      setLength(until ? "keep" : "open"); setStatusRevision(value => value + 1);
    }
  }
  const status = <>
    <div className="sp-status-line">
      <Button className="sp-status-emoji" disabled={busy || !host.emoji} aria-label={emoji ? `Statusemoji: ${emoji}. Vel ein annan` : "Vel statusemoji"} title="Vel emoji"
        onClick={event => {
          const memory = host.emoji;
          if (!memory) return;
          closeEmoji.current?.();
          closeEmoji.current = openEmojiPicker(event.currentTarget, memory, undefined, {
            title: "Vel statusemoji", closeLabel: "Lukk emoji", view: "sheet", selected: emoji,
            onSelect: chosen => { setEmoji(current => current === chosen ? "" : chosen); changed(); statusField.current?.focus({ preventScroll: true }); },
            onClose: () => { closeEmoji.current = null; }
          });
        }}>{emoji ? <span>{emoji}</span> : <Icon name="smile-plus" />}</Button>
      <TextField ref={statusField} label="Statusmelding" value={text} maxLength={100} placeholder="Til dømes: På tur" onChange={event => { setText(event.target.value); changed(); }} disabled={busy} />
    </div>
    <SavedStatusChoices key={profile.id} host={host} ownerId={profile.id} busy={busy} revision={statusRevision}
      onChoose={status => { setText(status.text); setEmoji(status.emoji); changed(); statusField.current?.focus({ preventScroll: true }); }} />
    <SelectField label="Fjern statusen" value={length} disabled={busy} onChange={event => { setLength(event.target.value as StatusLength | "keep"); changed(); }}>
      {ends && <option value="keep">Står {statusEndLabel(ends)}</option>}
      {lengths.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
    </SelectField>
  </>;
  return <div className="sp-profile-page">
    {!statusOnly && <ProfileIntro profile={profile} avatars={host.avatars} />}
    <Form onSubmit={event => { event.preventDefault(); void run(save, statusOnly ? "Statusen er lagra." : "Profilen er lagra."); }}>
      {statusOnly ? status : <>
        <TextField label="Visingsnamn" value={name} onChange={event => { setName(event.target.value); changed(); }} required disabled={busy} autoComplete="nickname" />
        <Section title="Status" description="Står ved namnet ditt i samtalane.">{status}</Section>
      </>}
      <div className="sp-form-actions"><Button type="submit" variant="primary" busy={busy} disabled={!statusOnly && !name.trim()}>Lagre</Button>
        {(profile.status_text || profile.status_emoji) && <Button variant="quiet" disabled={busy} onClick={() => void run(async () => {
          await host.saveStatus("", "", null); setText(""); setEmoji(""); setLength("open");
        }, "Statusen er fjerna.")}>Fjern statusen no</Button>}</div>
    </Form>
    {error && <Status tone="error">{error}</Status>}
    {notice && <Status>{notice}</Status>}
  </div>;
}

function ProfileIntro({ profile, avatars }: { profile: UserProfile; avatars?: AvatarActions | undefined }) {
  const about = <div className="sp-profile-intro-text">
    <strong>{profile.display_name}</strong>
    {profile.handle && <span>@{profile.handle}</span>}
    {profile.early_adopter && <span title="Du er blant dei første 50 på Sprøyt"><span aria-hidden="true">✨</span> Første 50 på Sprøyt</span>}
  </div>;
  return avatars ? <AvatarEditor key={profile.id} owner={profile.id} name={profile.display_name} actions={avatars}>{about}</AvatarEditor>
    : <div className="sp-profile-intro"><ProfileAvatar person={profile.id} fallback={<Avatar name={profile.display_name} />} />{about}</div>;
}

type DeviceState = "on" | "off" | "blocked" | "unsupported" | "unavailable";

/** What this device needs, in the words of the person who has it. */
const deviceText: Record<DeviceState, readonly [title: string, detail: string]> = {
  on: ["Denne eininga får varsel", "Du får dei også når Sprøyt er lukka."],
  off: ["Denne eininga får ikkje varsel enno", "Slå på, så får du vite om meldingar sjølv om Sprøyt er lukka."],
  blocked: ["Nettlesaren stoppar varsel frå Sprøyt", "Opne innstillingane for nettstaden i nettlesaren, og tillat varsel."],
  unsupported: ["Denne nettlesaren kan ikkje vise varsel", "På iPhone og iPad må du leggje Sprøyt på heimskjermen og opne det derifrå."],
  unavailable: ["Varsel er ikkje sette opp på denne serveren", "Vala under gjeld når det er på plass."]
};

/** The channels of this account, and the switch each of them has in its own header. */
export interface ChannelNotificationChoices { readonly groups: readonly NotificationGroup[]; readonly onChange: (channelId: string, enabled: boolean) => void }

export function PreviewNotifications({ host, channels }: { host: PreviewSettingsHost; channels?: ChannelNotificationChoices }) {
  const [settings, setSettings] = useState<NotificationSettings>();
  const [device, setDevice] = useState<DeviceState>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const latestHost = useRef(host); latestHost.current = host;
  useEffect(() => {
    let current = true;
    setBusy(true); setError("");
    void (async () => {
      try {
        const value = await latestHost.current.loadNotifications();
        const state = await deviceState(latestHost.current, value);
        if (current) { setSettings(value); setDevice(state); }
      } catch (error) { if (current) setError(errorText(error)); }
      finally { if (current) setBusy(false); }
    })();
    return () => { current = false; };
  }, [attempt]);
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError("");
    try { await action(); }
    catch (error) { setError(errorText(error)); }
    finally { setBusy(false); }
  }
  // A switch shows what the account has. It moves when the server has the new choice, and stays put when it does not.
  const choose = (change: Partial<NotificationPreferences>) => void run(async () => {
    if (!settings) return;
    const preferences = { ...settings.preferences, ...change };
    await host.saveNotifications(preferences);
    setSettings({ ...settings, preferences });
  });
  if (!settings) return error ? <Status tone="error">{error} <Button variant="quiet" disabled={busy} onClick={() => setAttempt(value => value + 1)}>Prøv igjen</Button></Status>
    : <Status>Hentar vala dine …</Status>;
  const { mode, directMessages, mentions } = settings.preferences, on = mode === "instant", others = settings.subscriptions - (device === "on" ? 1 : 0);
  return <div className="sp-notification-page">
    {device && <section className="sp-device-state" data-state={device} aria-label="Varsel på denne eininga">
      <Icon name={device === "on" ? "bell" : "bell-off"} />
      <div role="status"><strong>{deviceText[device][0]}</strong><p>{deviceText[device][1]}</p></div>
      {device === "off" && <Button variant="primary" busy={busy} onClick={() => void run(async () => {
        await host.enablePush(settings.publicKey);
        const value = await host.loadNotifications();
        setSettings(value); setDevice(await deviceState(host, value));
      })}>Slå på</Button>}
    </section>}
    <Section title="Kva vil du ha varsel om?" description="Gjeld kontoen din på alle einingar, og blir lagra med ein gong.">
      <CheckField toggle label="Varsel frå Sprøyt" checked={on} disabled={busy} onChange={event => choose({ mode: event.target.checked ? "instant" : "muted" })}
        hint={mode === "weekly" ? "Du har valt «Kvar veke», men vekeoversikta er ikkje laga enno. Slå på for å få varsel med ein gong." : "Svar i trådar du er med i, kjem alltid med."} />
      <CheckField toggle label="Direktemeldingar" checked={on && directMessages} disabled={busy || !on} onChange={event => choose({ directMessages: event.target.checked })} />
      <CheckField toggle label="Når nokon nemner deg" checked={on && mentions} disabled={busy || !on} onChange={event => choose({ mentions: event.target.checked })} />
    </Section>
    {channels && channels.groups.length > 0 && <Section title="Kanalane dine" description={on
      ? "Ein kanal er stille til du slår han på. Då får du varsel om alle nye meldingar der. Bjølla ved namnet på kanalen gjer det same."
      : "Slå på «Varsel frå Sprøyt» for å velje kanalar."}>
      <ChannelNotificationList groups={channels.groups} on={on} onChange={channels.onChange} />
    </Section>}
    {others > 0 && <p className="sp-help">{others === 1 ? "Éi anna eining" : `${others} andre einingar`} på kontoen din får også varsel.</p>}
    {error && <Status tone="error">Fekk ikkje lagra. {error}</Status>}
  </div>;
}

export async function deviceState(host: PreviewSettingsHost, settings: NotificationSettings): Promise<DeviceState> {
  if (!settings.enabled) return "unavailable";
  if (!("Notification" in window && "PushManager" in window && "serviceWorker" in navigator)) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  // An answer that never came is no proof. Turning it on again is harmless.
  return Notification.permission === "granted" && await host.deviceRegistered().catch(() => false) ? "on" : "off";
}

export function PreviewSettingsPage({ kind, host, channels, onClose }: { kind: "profile" | "notifications"; host: PreviewSettingsHost; channels?: ChannelNotificationChoices; onClose(): void }) {
  return <DestinationPage open title={kind === "profile" ? "Profil og status" : "Varsel"} closeLabel="Tilbake til menyen" onClose={onClose}>
    {kind === "profile" ? <PreviewProfile host={host} /> : <PreviewNotifications host={host} {...(channels ? { channels } : {})} />}
  </DestinationPage>;
}

function StatusDialog({ host, onClose }: { host: PreviewSettingsHost; onClose(): void }) {
  return <Dialog open title="Status" closeLabel="Lukk status" onClose={onClose}><PreviewProfile host={host} statusOnly /></Dialog>;
}

/** Other members' statuses are informational; only your own opens the editor. */
export function MessageProfileStatus({ host, userId, own, compact = false }: { host: PreviewSettingsHost; userId: string; own: boolean; compact?: boolean }) {
  const profile = host.profileFor?.(userId);
  const status = [profile?.status_emoji.trim(), profile?.status_text.trim()].filter(Boolean).join(" ");
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const statusId = useId();
  if (!status && !open) return null;
  if (compact) return <>
    {status && <button ref={trigger} type="button" className="kr-status-trigger" popoverTarget={statusId}
      aria-label={`Vis status: ${status}`} title={status}>
      <span>{profile?.status_emoji.trim() || "💬"}</span>
      <span className="kr-status-label">{profile?.status_text.trim()}</span>
    </button>}
    <div id={statusId} popover="auto" className="kr-status-detail" aria-label="Personleg status">
      <p>{status}</p>
      {own && <Button variant="quiet" onClick={event => {
        event.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover();
        setOpen(true);
      }}>Endre status</Button>}
      <button type="button" popoverTarget={statusId} popoverTargetAction="hide">Lukk</button>
    </div>
    {open && <StatusDialog host={host} onClose={() => {
      setOpen(false); requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
    }} />}
  </>;
  if (!own) return <span className="sp-message-profile-status" title={status}>{status}</span>;
  return <>
    {status && <button ref={trigger} type="button" className="sp-message-profile-status sp-message-status-edit"
      aria-label={`Endre status: ${status}`} title="Endre status"
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation(); event.currentTarget.focus({ preventScroll: true }); setOpen(true);
      }}>{status}</button>}
    {open && <StatusDialog host={host} onClose={() => {
      setOpen(false); requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
    }} />}
  </>;
}
