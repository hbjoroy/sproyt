import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { eventReferencePlugin } from "./event-references";
import type { ChannelEvent } from "../../channel-events";
import { eventWhen } from "../../event-time";

const parser = unified().use(remarkParse).use(remarkGfm);
/** The start is enough beside the writing field. */
export const eventContextWhen = (event: ChannelEvent) => eventWhen({ ...event, ends_at: null });
/** Use the display parser so escaped text, code and links are never mistaken for a reference. */
export function messageWithEventContext(source: string, event: ChannelEvent): string {
  const codes = new Set<string>();
  eventReferencePlugin(source, { events: [], href: () => "", open() {} }, codes)()(parser.parse(source));
  if ([event.code, ...event.aliases].some(code => codes.has(code))) return source;
  if (codes.size >= 50) throw new Error("Meldinga har allereie 50 arrangementsreferansar. Fjern ein referanse eller den valde arrangementskonteksten før du sender.");
  return `${source}${source ? "\n\n" : ""}#arr:${event.code}`;
}
