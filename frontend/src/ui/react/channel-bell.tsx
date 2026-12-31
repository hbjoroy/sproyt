import { Button, CheckField, Section, Status } from "@sproyt/ui/react";
import { useEffect, useRef, useState } from "react";
import type { ConversationSnapshot, NotificationGroup } from "../../application/conversation-snapshot";
import { deviceState, type PreviewSettingsHost } from "./preview-settings";
import { Icon } from "./icons";

export type ChannelNotificationState = NotificationGroup["channels"][number];
export const channelNotification = (snapshot: ConversationSnapshot, channelId: string | undefined) =>
  snapshot.notificationGroups.flatMap(group => group.channels).find(channel => channel.id === channelId);

export function NotificationToggle({ channel, onToggle }: { readonly channel: Omit<ChannelNotificationState, "error">; readonly onToggle: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (channel.pending || !restoreFocus.current) return;
    restoreFocus.current = false;
    // Disabling or moving a keyed DOM button can drop focus to the body.
    // Never take focus back from another control the user moved to meanwhile.
    if (document.activeElement === document.body || document.activeElement === button.current) button.current?.focus({ preventScroll: true });
  }, [channel.pending, channel.enabled]);
  const label = `${channel.enabled ? "Slå av" : "Slå på"} varsel for ${channel.name}`;
  return <Button ref={button} className="sp-channel-notification-toggle" variant="symbol" busy={channel.pending}
    aria-label={label} title={label} aria-pressed={channel.enabled}
    onClick={event => {
      event.currentTarget.focus({ preventScroll: true });
      restoreFocus.current = true;
      onToggle();
    }}><Icon name={channel.enabled ? "bell" : "bell-off"} /></Button>;
}

/** The bell beside the name of the channel. A channel that is on helps nobody when the account or
 * the device is off, so the answer to the choice says what is still missing. */
export function ChannelBell({ channel, settings, onChange, onOpenSettings }: {
  readonly channel: ChannelNotificationState; readonly settings: PreviewSettingsHost;
  readonly onChange: (channelId: string, enabled: boolean) => void; readonly onOpenSettings: () => void;
}) {
  const [note, setNote] = useState<{ text: string; action?: "settings" | "retry" }>();
  const asked = useRef<boolean | null>(null);
  const latest = useRef(settings); latest.current = settings;
  useEffect(() => {
    if (channel.pending || asked.current === null) return;
    const wanted = asked.current; asked.current = null;
    if (channel.error) { setNote({ text: channel.error, action: "retry" }); return; }
    if (channel.enabled !== wanted) return;
    if (!wanted) { setNote({ text: `Du får ikkje lenger varsel om alle meldingar i #${channel.name}.` }); return; }
    let current = true;
    void (async () => {
      const value = await latest.current.loadNotifications(), account = value.preferences.mode === "instant";
      const missing = !account ? "varsel frå Sprøyt er slått av på kontoen din"
        : await deviceState(latest.current, value) === "on" ? "" : "denne eininga får ikkje varsel enno";
      return missing ? { text: `Varsel frå #${channel.name} er på, men ${missing}.`, action: "settings" as const } : { text: `Du får varsel om alle nye meldingar i #${channel.name}.` };
    })().catch(() => ({ text: `Varsel frå #${channel.name} er på.` })).then(value => { if (current) setNote(value); });
    return () => { current = false; };
  }, [channel.pending, channel.enabled, channel.error, channel.name]);
  useEffect(() => {
    if (!note || note.action) return;
    const timer = window.setTimeout(() => setNote(undefined), 6000);
    return () => clearTimeout(timer);
  }, [note]);
  const toggle = () => { setNote(undefined); asked.current = !channel.enabled; onChange(channel.id, !channel.enabled); };
  return <div className="kr-bell" onKeyDown={event => { if (event.key === "Escape" && note) { event.stopPropagation(); setNote(undefined); } }}>
    <NotificationToggle channel={channel} onToggle={toggle} />
    <div role="status">{note && <div className="kr-bell-note"><p>{note.text}</p>
        <Button variant="symbol" aria-label="Lukk meldinga om varsel" onClick={() => setNote(undefined)}><span aria-hidden="true">×</span></Button>
        {note.action === "settings" && <Button variant="primary" onClick={() => { setNote(undefined); onOpenSettings(); }}>Ordne varsel</Button>}
        {note.action === "retry" && <Button variant="primary" onClick={toggle}>Prøv igjen</Button>}</div>}</div>
  </div>;
}

/** Every channel the person is in, with the same switch as the bell in the channel. */
export function ChannelNotificationList({ groups, on, onChange }: {
  readonly groups: readonly NotificationGroup[]; readonly on: boolean; readonly onChange: (channelId: string, enabled: boolean) => void;
}) {
  return <>{groups.map(group => <Section key={group.id} level={4} title={group.name}>
    {group.channels.map(channel => <div key={channel.id}>
      <CheckField toggle label={`#${channel.name}`} checked={on && channel.enabled} disabled={!on} aria-busy={channel.pending || undefined}
        onChange={() => { if (!channel.pending) onChange(channel.id, !channel.enabled); }} />
      {channel.error && <Status tone="error">{channel.error}</Status>}
    </div>)}
  </Section>)}</>;
}
