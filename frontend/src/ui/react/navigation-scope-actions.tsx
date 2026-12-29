import { MenuItem } from "@sproyt/ui/react";
import { createContext, useContext, type ReactNode } from "react";
import type { ConversationSnapshotGroup } from "../../application/conversation-snapshot";
import type { ManagementTarget } from "../../application/management-target";
import { ActionMenu } from "./action-menu";
import { Icon, type IconName } from "./icons";
import type { CommunityDestination, CommunityHost } from "./preview-community";

/** The list owns favourites; where the row has no star of its own, the menu offers it. */
export interface GroupFavorite { readonly pinned: boolean; readonly disabled: boolean; readonly title?: string; readonly toggle: () => void }
export const GroupFavoriteContext = createContext<GroupFavorite | null>(null);

/** Everything here opens a page; nothing changes until the person acts there. */
export function NavigationScopeActions({ group, host, onNavigate }: {
  readonly group: ConversationSnapshotGroup; readonly host: CommunityHost; readonly onNavigate: (page: ManagementTarget) => void;
}) {
  const favorite = useContext(GroupFavoriteContext);
  const circle = group.circle;
  const manages = !!circle && ["owner", "moderator"].includes(circle.role);
  if (group.id === "scope:direct") return null;
  return <ActionMenu className="sp-scope-action" label={`Val for ${group.name}`}>{close => {
    const item = (icon: IconName, text: string, label: string, open: () => void): ReactNode =>
      <MenuItem icon={<Icon name={icon} />} aria-label={label} onClick={() => { close(); open(); }}>{text}</MenuItem>;
    const go = (icon: IconName, text: string, label: string, destination: CommunityDestination) =>
      item(icon, text, label, () => onNavigate({ kind: "community", destination }));
    return <>
      {go("hash", "Finn kanalar", `Finn kanalar i ${group.name}`, circle ? { kind: "channels", circleId: circle.id } : { kind: "global-channels" })}
      {go("plus", "Ny kanal", `Ny kanal i ${group.name}`, { kind: "create-channel", circleId: circle?.id ?? null })}
      <hr className="sp-menu-rule" />
      {circle && go("users", "Medlemmer", `Medlemmer i ${group.name}`, { kind: "circle-members", circleId: circle.id })}
      {(!circle || manages) && go("user-plus", "Inviter", circle ? `Inviter til ${group.name}` : "Inviter ny brukar til Sprøyt",
        circle ? { kind: "invite", circleId: circle.id } : { kind: "global-invite" })}
      {circle && manages && host.chatAgents && item("bot", "Agentar", `Agentar i ${group.name}`, () => onNavigate({ kind: "chat-agents", circleId: circle.id }))}
      {circle && host.agentMemory && host.selfId() && item("notebook-pen", "Mitt agentminne", `Mitt agentminne i ${group.name}`, () => onNavigate({ kind: "memory", circleId: circle.id }))}
      {circle && <hr className="sp-menu-rule" />}
      {circle && favorite && <MenuItem icon={<Icon name="star" />} aria-pressed={favorite.pinned} disabled={favorite.disabled} title={favorite.title}
        aria-label={favorite.pinned ? `Løys ${group.name} frå favorittar` : `Fest ${group.name} som favoritt`}
        onClick={() => { close(); favorite.toggle(); }}>{favorite.pinned ? "Løys frå favorittar" : "Fest som favoritt"}</MenuItem>}
      {circle?.role === "owner" && go("pencil", "Endre namn", `Endre namn på ${group.name}`, { kind: "rename-circle", circleId: circle.id })}
      {circle && item("settings", "Om kretsen", `Om ${group.name}`, () => onNavigate({ kind: "circle", circleId: circle.id }))}
    </>;
  }}</ActionMenu>;
}
