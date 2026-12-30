import type { UserProfile } from "./types";

export type StatusLength = "open" | "hour" | "four-hours" | "today" | "week";

const expired = (profile: UserProfile, now: number) => profile.status_expires_at !== null && Date.parse(profile.status_expires_at) <= now;

/** The server hides an expired status in its next answer; an open client must do it by itself. */
export function withoutExpiredStatus(profiles: UserProfile[], now = Date.now()): UserProfile[] {
  return profiles.some(profile => expired(profile, now))
    ? profiles.map(profile => expired(profile, now) ? { ...profile, status_text: "", status_emoji: "", status_expires_at: null } : profile)
    : profiles;
}

export function nextStatusExpiry(profiles: readonly UserProfile[]): number | null {
  const times = profiles.flatMap(profile => profile.status_expires_at ? [Date.parse(profile.status_expires_at)] : []).filter(Number.isFinite);
  return times.length ? Math.min(...times) : null;
}

/** «Today» follows the reader's own clock, so a status set in the evening lasts until midnight there. */
export function statusEnd(length: StatusLength, now = new Date()): string | null {
  const end = new Date(now);
  if (length === "open") return null;
  if (length === "hour") end.setHours(end.getHours() + 1);
  else if (length === "four-hours") end.setHours(end.getHours() + 4);
  else if (length === "today") end.setHours(24, 0, 0, 0);
  else end.setDate(end.getDate() + 7);
  return end.toISOString();
}

export function statusEndLabel(expiresAt: string, now = new Date()): string {
  const end = new Date(expiresAt), locale = ["nn-NO", "nb-NO"];
  const midnight = new Date(now); midnight.setHours(24, 0, 0, 0);
  if (end.getTime() === midnight.getTime()) return "til midnatt";
  const time = end.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  return end.toDateString() === now.toDateString() ? `til kl. ${time}`
    : `til ${end.toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" })} kl. ${time}`;
}
