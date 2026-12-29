import { Avatar } from "@sproyt/ui/react";
import type { ReactNode } from "react";
import type { UserProfile } from "../../types";
import { ActionMenu } from "./action-menu";
import { PersonCardButton } from "./person-card";
import { ProfileAvatar } from "./profile-avatar";

export type PersonRole = "owner" | "moderator" | "member" | "observer";
const rank: Readonly<Record<PersonRole, number>> = { owner: 0, moderator: 1, member: 2, observer: 3 };
/** Ordinary membership needs no label; the exceptions do. */
export const roleLabel = (role: PersonRole | undefined) => role === "owner" ? "Eigar" : role === "moderator" ? "Moderator" : role === "observer" ? "Lesar" : "";

export const byRoleAndName = (role: (person: UserProfile) => PersonRole | undefined) => (a: UserProfile, b: UserProfile) =>
  rank[role(a) ?? "member"] - rank[role(b) ?? "member"] || a.display_name.localeCompare(b.display_name, "nb");
export const matchesPerson = (person: UserProfile, query: string) =>
  `${person.display_name} ${person.handle ?? ""}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());

/** The same row wherever people are listed: who, what they say about
 * themselves, their role, and one menu with everything that can be done. */
export function PeopleList({ people, selfId, role, label, emptyLabel, action, menu }: {
  readonly people: readonly UserProfile[]; readonly selfId: string | null; readonly label?: string; readonly emptyLabel: string;
  readonly role?: (person: UserProfile) => PersonRole | undefined;
  /** The one command this list is for, shown in the row. */
  readonly action?: (person: UserProfile) => ReactNode;
  /** Return null when there is nothing to do with this person. */
  readonly menu?: (person: UserProfile, close: () => void) => ReactNode;
}) {
  if (!people.length) return <p className="sp-empty">{emptyLabel}</p>;
  return <ul className="sp-person-list sp-people" aria-label={label}>{people.map(person => {
    const detail = [person.id === selfId ? "Deg" : "", person.kind === "agent" ? "Agent" : "", person.handle ? `@${person.handle}` : "",
      [person.status_emoji, person.status_text].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
    const position = roleLabel(role?.(person));
    return <li className="sp-person" key={person.id}>
      <PersonCardButton id={person.id} name={person.display_name} className="sp-people-open">
        <span className="sp-people-face"><ProfileAvatar person={person.id} fallback={<Avatar name={person.display_name} />} /></span>
        <span className="sp-person-info">{person.display_name}{detail && <small>{detail}</small>}</span>
      </PersonCardButton>
      {position && <span className="sp-people-role">{position}</span>}
      {action?.(person)}
      {menu?.(person, () => {}) ? <ActionMenu label={`Val for ${person.display_name}`}>{close => menu(person, close)}</ActionMenu>
        : menu && <span className="sp-people-no-menu" />}
    </li>;
  })}</ul>;
}
