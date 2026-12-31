import type { ReactNode } from "react";
import type { ConversationSnapshotGroup } from "../../application/conversation-snapshot";
import type { Channel } from "../../types";
import { useCommunityViewScope } from "./direct-message-picker";
import { Icon, type IconName } from "./icons";
import type { CommunityDestination, CommunityHost } from "./preview-community";
import { useReading } from "./use-reading";

/** The list shows the channels the reader is in. This row says which open ones remain, and leads to them. */
export function MoreChannels({ group, channels, host, open, onNavigate }: {
  readonly group: ConversationSnapshotGroup; readonly channels: readonly Readonly<Channel>[]; readonly host: CommunityHost;
  readonly open: boolean; readonly onNavigate: (destination: CommunityDestination) => void;
}) {
  const circleId = group.circle?.id ?? null;
  // A search narrows the group, so membership comes from the channels themselves.
  const mine = channels.filter(channel => !channel.is_direct && !channel.is_personal && channel.circle_id === circleId).map(channel => channel.id);
  const scope = useCommunityViewScope(host, `more:${circleId ?? "Felles"}`);
  const reading = useReading(`${scope.owner}:${circleId}`, scope.capture, () => host.joinable(circleId), open ? [...mine].sort().join() : null);
  if (!open) return null;
  const others = reading.value?.filter(channel => !mine.includes(channel.id));
  const row = (icon: IconName, text: string, label: string, destination: CommunityDestination, count?: number, detail?: string): ReactNode =>
    <button type="button" className="sp-nav-more" aria-label={label} onClick={() => onNavigate(destination)}>
      <Icon name={icon} /><span className="sp-nav-more-copy"><span>{text}</span>{detail && <small>{detail}</small>}</span>
      {count && <span className="sp-nav-more-count">{count}</span>}</button>;
  const directory: CommunityDestination = circleId ? { kind: "channels", circleId } : { kind: "global-channels" };
  if (others?.length) {
    const text = `${others.length === 1 ? "Kanal" : "Kanalar"} du kan bli med i`, names = others.map(channel => channel.name).join(", ");
    return row("plus", text, `${text}: ${names}. ${group.name}`, directory, others.length, names);
  }
  // Without an answer the way to the channels still has to be open.
  if (!others && reading.failure) return row("hash", "Finn kanalar", `Finn fleire kanalar i ${group.name}`, directory);
  if (mine.length) return null;
  return others ? <><p className="sp-product-nav-empty">Du er ikkje med i nokon kanal her, og det er ingen opne å bli med i.</p>
    {row("plus", "Ny kanal", `Lag ein kanal i ${group.name}`, { kind: "create-channel", circleId })}</>
    : <p className="sp-product-nav-empty" role="status">Hentar kanalar …</p>;
}
