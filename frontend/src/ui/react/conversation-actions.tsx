import { Button, Dialog, MenuItem, Status } from "@sproyt/ui/react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ConversationSnapshot } from "../../application/conversation-snapshot";
import type { ManagementTarget } from "../../application/management-target";
import type { ProcessPilotApi } from "../../process-pilot";
import type { ViewTarget } from "../../view-history";
import { useActionMenu } from "./action-menu";
import { AgentLocationSharingDialog } from "./agent-location-sharing";
import { LeaveChannel } from "./channel-page";
import { Icon } from "./icons";
import { PreviewCommunity, type CommunityHost } from "./preview-community";
import { ProcessPilotChannelAction } from "./process-pilot";

export interface ConversationActionsHost {
  readonly community: CommunityHost;
  readonly processPilot: ProcessPilotApi;
  readonly agentLocations: Parameters<typeof AgentLocationSharingDialog>[0]["api"];
  processPilotIdentity(): string;
  managementCapabilities(): { readonly agent: boolean; readonly heart: boolean };
  navigateView(target: ViewTarget): void;
  setChannelNotifications(channelId: string, enabled: boolean): void;
}

type Section = "about" | "members" | "agents";
interface Props {
  readonly snapshot: ConversationSnapshot;
  readonly host: ConversationActionsHost;
  readonly onDetails: (channelId: string, focusMemberAction: boolean, section?: Section) => void;
}

function unreadReplies(snapshot: ConversationSnapshot): number {
  return snapshot.threadSummaryStatus.ready ? snapshot.threadSummaries.reduce((sum, item) => sum + item.unread_count, 0) : 0;
}
const threadsLabel = (unread: number) => unread ? `Trådar i samtalen, ${unread} uleste svar` : "Trådar i samtalen";
const managementPage = (page: ManagementTarget): ViewTarget => ({ kind: "management", page });

function ProcessPilotItem({ api, channelId, onOpen }: { readonly api: ProcessPilotApi; readonly channelId: string; readonly onOpen: () => void }) {
  const [available, setAvailable] = useState(false);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setAvailable(false); setError(false);
    void api.configuration(channelId, controller.signal).then(configuration => {
      if (!controller.signal.aborted) setAvailable(configuration.can_configure || configuration.can_start);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [api, channelId, attempt]);
  return available ? <MenuItem icon={<Icon name="zap" />} onClick={onOpen}>Prosesspilot</MenuItem>
    : error ? <MenuItem icon={<Icon name="zap" />} onClick={() => setAttempt(value => value + 1)}>Prøv å hente prosessval igjen</MenuItem> : null;
}

/** Everything about one conversation, in the same order in both editions and at every width.
 * It stays mounted while its container is closed, because it owns the dialogs it opens. */
export function ConversationMenu({ snapshot, host, open, close, onDetails, onLatest, onThreads }: Props & {
  readonly open: boolean; readonly close: () => void; readonly onLatest?: () => void; readonly onThreads?: () => void;
}) {
  const [dialog, setDialog] = useState<"invite" | "location" | "process" | "leave" | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLDetailsElement>(null);
  const channel = snapshot.activeChannel;
  const owner = host.community.selfId();
  useEffect(() => { if (!open && more.current) more.current.open = false; }, [open]);
  useEffect(() => { setDialog(null); }, [owner, channel?.id, channel?.role]);
  if (!channel) return null;
  const isChannel = !channel.is_direct && !channel.is_personal;
  const notifications = snapshot.groups.flatMap(group => group.conversations).find(item => item.id === channel.id)?.notifications;
  const circle = snapshot.circles.find(item => item.id === channel.circle_id);
  const circleRole = circle?.role;
  const finds = isChannel && (!channel.circle_id || !!circle);
  const manages = ["owner", "moderator"].includes(channel.role);
  const managesAgents = !!owner && !!channel.circle_id && (manages
    || (channel.kind !== "private" && channel.role === "member" && ["owner", "moderator"].includes(circleRole ?? "")));
  const unread = unreadReplies(snapshot);
  const act = (action: () => void) => () => { close(); action(); };
  const details = (section: Section, focusMemberAction = false) => act(() => onDetails(channel.id, focusMemberAction, section));
  // WebKit suppresses native dialogs below hidden ancestors, so they belong to
  // the visible theme root rather than to the menu that just closed.
  const root = panel.current?.closest(".sp-theme");
  const done = () => setDialog(null);
  return <div ref={panel} className="sp-conversation-menu" role="group" aria-label={`${isChannel ? "Kanalval" : "Samtaleval"}: ${channel.name}`}>
    {finds && <MenuItem icon={<Icon name="hash" />} aria-label={`Byt eller finn kanal i ${circle?.name ?? "Felles"}`} onClick={act(() => host.navigateView(managementPage({ kind: "community",
      destination: circle ? { kind: "channels", circleId: circle.id } : { kind: "global-channels" } })))}>Byt eller finn kanal</MenuItem>}
    {onLatest && <MenuItem icon={<Icon name="arrow-down" />} onClick={act(onLatest)}>Gå til siste</MenuItem>}
    {onThreads && <MenuItem icon={<Icon name="messages-square" />} detail={unread > 0 && <span aria-hidden="true">{unread > 99 ? "99+" : unread}</span>}
      aria-label={threadsLabel(unread)} onClick={act(onThreads)}>Trådar</MenuItem>}
    {notifications && <><MenuItem icon={<Icon name={notifications.enabled ? "bell" : "bell-off"} />} aria-pressed={notifications.enabled} aria-busy={notifications.pending || undefined}
      aria-label={`${notifications.enabled ? "Slå av" : "Slå på"} varsel for ${channel.name}`} detail={notifications.enabled ? "På" : "Av"}
      onClick={() => { if (!notifications.pending) host.setChannelNotifications(channel.id, !notifications.enabled); }}>Varsel</MenuItem>
      {notifications.error && <Status tone="error">{notifications.error}</Status>}</>}
    {(finds || onLatest || onThreads || notifications) && <hr className="sp-menu-rule" />}
    {channel.is_direct && <MenuItem icon={<Icon name="users" />} aria-label={`Medlemmer i ${snapshot.title}`} onClick={details("members")}>Om samtalen</MenuItem>}
    {channel.is_personal && <MenuItem icon={<Icon name="settings" />} onClick={details("about")}>Chatlogginnstillingar</MenuItem>}
    {isChannel && <>
      <MenuItem icon={<Icon name="users" />} aria-label={`Medlemmer i ${channel.name}`} onClick={details("members")}>Medlemmer</MenuItem>
      {manages && <MenuItem icon={<Icon name="user-plus" />} onClick={details("members", true)}>Legg til folk</MenuItem>}
      {managesAgents && <MenuItem icon={<Icon name="bot" />} onClick={details("agents")}>Agentar i kanalen</MenuItem>}
      <MenuItem icon={<Icon name="settings" />} onClick={details("about")}>Om kanalen</MenuItem>
      <details ref={more} className="sp-menu-more"><summary>Fleire val</summary>
        {circleRole === "owner" && <MenuItem icon={<Icon name="user-plus" />} onClick={act(() => setDialog("invite"))}>Inviter til kretsen</MenuItem>}
        {open && <ProcessPilotItem key={`${owner}:${channel.id}:${channel.role}:${circleRole}`} api={host.processPilot} channelId={channel.id}
          onOpen={act(() => setDialog("process"))} />}
        <MenuItem icon={<Icon name="map-pin" />} onClick={act(() => setDialog("location"))}>Del posisjon med agent</MenuItem>
        {host.managementCapabilities().agent && manages && <MenuItem icon={<Icon name="key" />}
          onClick={act(() => host.navigateView(managementPage({ kind: "advanced", feature: "agent", channelId: channel.id })))}>Tilgang for eksterne agentar</MenuItem>}
        {host.managementCapabilities().heart && <MenuItem icon={<Icon name="wrench" />}
          onClick={act(() => host.navigateView(managementPage({ kind: "advanced", feature: "heart", channelId: channel.id })))}>Prosessoppsett</MenuItem>}
      </details>
      <hr className="sp-menu-rule" />
      <MenuItem icon={<Icon name="log-out" />} tone="danger" onClick={act(() => setDialog("leave"))}>Forlat kanalen</MenuItem>
    </>}
    {root && isChannel && dialog && createPortal(<>
      {dialog === "process" && <Dialog open title={`Prosesspilot: ${channel.name}`} closeLabel="Lukk prosesspilot" onClose={done}>
        <ProcessPilotChannelAction key={`${host.processPilotIdentity()}:${channel.id}`} api={host.processPilot} channelId={channel.id} />
      </Dialog>}
      {dialog === "leave" && <LeaveChannel host={host.community} channel={channel} onClose={done} />}
      {dialog === "location" && <AgentLocationSharingDialog api={host.agentLocations} channelId={channel.id} channelName={channel.name} onClose={done} />}
      {dialog === "invite" && channel.circle_id && <PreviewCommunity destination={{ kind: "invite", circleId: channel.circle_id }} snapshot={snapshot}
        host={host.community} onNavigate={() => {}} onClose={done} />}
    </>, root)}
  </div>;
}

/** The editorial heading has room for the frequent actions beside the name. */
export function ConversationToolbar({ snapshot, host, onDetails, onLatest, onThreads }: Props & { readonly onLatest: () => void; readonly onThreads: () => void }) {
  const menu = useActionMenu(300), id = useId();
  const channel = snapshot.activeChannel;
  useEffect(() => { menu.hide(); }, [channel?.id, channel?.role]);
  if (!channel) return <Button variant="quiet" onClick={onLatest}>Gå til siste</Button>;
  const unread = unreadReplies(snapshot), label = threadsLabel(unread);
  const members = `Medlemmer i ${channel.is_direct ? snapshot.title : channel.name}`;
  return <>
    <Button variant="quiet" onClick={onLatest}>Gå til siste</Button>
    <Button variant="quiet" className="sp-context-menu-trigger sp-message-symbol" aria-label={label} title={label} onClick={onThreads}>
      <Icon name="messages-square" />{unread > 0 && <span className="sp-thread-directory-count" aria-hidden="true">{unread > 99 ? "99+" : unread}</span>}</Button>
    {channel.is_personal ? <Button variant="quiet" onClick={() => onDetails(channel.id, false)}>Chatlogginnstillingar</Button>
      : <Button variant="quiet" className="sp-context-menu-trigger sp-message-symbol" aria-label={members} title={channel.is_direct ? "Om samtalen" : members}
        onClick={() => onDetails(channel.id, false, "members")}><Icon name="users" /></Button>}
    {!channel.is_direct && !channel.is_personal && <>
      <Button ref={menu.trigger} variant="quiet" className="sp-context-menu-trigger sp-message-symbol" aria-label="Kanalval" title="Kanalval"
        aria-expanded={menu.open} aria-controls={id} onClick={menu.toggle}><Icon name="ellipsis" /></Button>
      <div ref={menu.panel} id={id} popover="auto" className="sp-menu sp-action-menu" onKeyDown={menu.onKeyDown}
        onToggle={menu.onToggle}>
        <ConversationMenu snapshot={snapshot} host={host} onDetails={onDetails} open={menu.open} close={menu.close} />
      </div></>}
  </>;
}
