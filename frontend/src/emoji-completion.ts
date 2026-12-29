import { catalogEmoji, searchEmoji, type CatalogEmoji } from "./emoji-catalog";
import { emojiName } from "./circle-emojis";
import type { PersonalEmoji } from "./personal-emoji";

export type EmojiChoice = CatalogEmoji;

/** A lone colon offers what the person uses most; after that the same search as the picker. */
export function findEmoji(query: string, memory?: Pick<PersonalEmoji, "mostUsed" | "weight">,
  drawn: ReadonlyArray<EmojiChoice & { readonly words: string }> = []): readonly EmojiChoice[] {
  if (query) return searchEmoji(query, emoji => memory?.weight(emoji) ?? 0, drawn).slice(0, 8);
  const own = new Map<string, EmojiChoice>(drawn.map(item => [item.emoji, item]));
  return (memory?.mostUsed(8, emoji => emojiName(emoji) === undefined || own.has(emoji)) ?? []).map(emoji => own.get(emoji) ?? catalogEmoji(emoji));
}

export interface EmojiToken { readonly start: number; readonly end: number; readonly query: string }

function inCode(prefix: string): boolean {
  let fence: { marker: string; length: number } | undefined;
  let inline = 0;
  const lines = prefix.split("\n");
  for (const line of lines) {
    const boundary = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
    const delimiter = boundary?.[1];
    if (delimiter && !inline) {
      if (!fence) fence = { marker: delimiter[0]!, length: delimiter.length };
      else if (delimiter[0] === fence.marker && delimiter.length >= fence.length && !boundary?.[2]?.trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    for (const match of line.matchAll(/(?<!\\)`+/gu)) {
      if (!inline) inline = match[0].length;
      else if (inline === match[0].length) inline = 0;
    }
  }
  return Boolean(fence || inline || /^(?: {4}|\t)/u.test(lines.at(-1) ?? ""));
}

export function emojiToken(value: string, start: number | null, end = start): EmojiToken | null {
  if (start === null || start !== end || !Number.isInteger(start) || start < 0 || start > value.length) return null;
  // Inside a token, wait until its end instead of replacing a partial suffix.
  if (/[\p{L}\p{N}_+:-]/u.test(value[start] ?? "")) return null;
  const match = value.slice(0, start).match(/(?:^|\s):([\p{L}\p{N}_+-]{0,40}):?$/u);
  if (!match || (!match[1] && match[0].trim() !== ":")) return null;
  const tokenStart = start - match[0].trimStart().length;
  return inCode(value.slice(0, tokenStart)) ? null : { start: tokenStart, end: start, query: match[1]! };
}
