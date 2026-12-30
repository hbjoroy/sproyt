/** Event dates in Nynorsk. Browsers often lack the language, and then fall back to English or Bokmål. */
const weekdays = ["sundag", "måndag", "tysdag", "onsdag", "torsdag", "fredag", "laurdag"];
const months = ["januar", "februar", "mars", "april", "mai", "juni", "juli", "august", "september", "oktober", "november", "desember"];
export type EventMoment = { readonly year: number; readonly month: number; readonly day: number; readonly weekday: number; readonly time: string };

/** The wall clock in one timezone, or null when the instant or the zone is unknown. */
export function eventMoment(instant: string, timezone?: string): EventMoment | null {
  try {
    const parts = new Intl.DateTimeFormat("sv-SE", { ...(timezone && { timeZone: timezone }), year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(instant));
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value ?? "";
    const year = Number(part("year")), month = Number(part("month")), day = Number(part("day"));
    return { year, month, day, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(), time: `${part("hour")}:${part("minute")}` };
  } catch { return null; }
}

const date = (moment: EventMoment, thisYear: number) => `${weekdays[moment.weekday]} ${moment.day}. ${months[moment.month - 1]}${moment.year === thisYear ? "" : ` ${moment.year}`}`;
/** The leaf in a calendar: «jan.» over «9». Short month names stand without a full stop. */
export const eventLeaf = (moment: EventMoment) => ({ month: months[moment.month - 1]!.length <= 4 ? months[moment.month - 1]! : `${months[moment.month - 1]!.slice(0, 3)}.`, day: String(moment.day) });
export const eventDate = (instant: string, timezone?: string) => {
  const moment = eventMoment(instant, timezone);
  return moment ? `${moment.day}. ${eventLeaf(moment).month}` : "";
};

/** «laurdag 9. januar kl. 10:00–16:00». The timezone is only news to someone whose clock shows something else. */
export function eventWhen(event: { readonly starts_at: string; readonly ends_at: string | null; readonly timezone: string }, now = new Date()): string {
  const start = eventMoment(event.starts_at, event.timezone);
  if (!start) return `${event.starts_at} (${event.timezone})`;
  const end = event.ends_at ? eventMoment(event.ends_at, event.timezone) : null, local = eventMoment(event.starts_at), year = now.getFullYear();
  const sameDay = end && end.year === start.year && end.month === start.month && end.day === start.day;
  const elsewhere = local && (local.time !== start.time || local.day !== start.day);
  return `${date(start, year)} kl. ${start.time}${!end ? "" : sameDay ? `–${end.time}` : ` til ${date(end, year)} kl. ${end.time}`}${elsewhere ? ` (tidssone ${event.timezone})` : ""}`;
}
