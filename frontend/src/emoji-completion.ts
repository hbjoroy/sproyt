import { reactionEmoji } from "@sproyt/ui/react";

const shortNames: Readonly<Record<string, readonly string[]>> = {
  "👍": ["thumbsup", "+1"], "❤️": ["heart", "love"], "😂": ["joy", "laughing"],
  "🎉": ["tada", "party"], "😮": ["open_mouth", "wow"], "🙏": ["pray", "thanks"],
  "😊": ["blush", "smile"], "😍": ["heart_eyes"], "🤔": ["thinking"], "😢": ["cry"],
  "😎": ["sunglasses", "cool"], "🔥": ["fire"], "👏": ["clap"], "💯": ["100"],
  "✅": ["white_check_mark", "check"], "👀": ["eyes"], "☕": ["coffee"], "🍰": ["cake"],
  "🌊": ["ocean"], "🚶": ["walking"], "🌞": ["sunny", "sun"], "💪": ["muscle"],
  "🤗": ["hugging", "hug"], "👋": ["wave", "hello"], "🍻": ["beers", "cheers"], "😀": ["grinning"],
};

export interface EmojiChoice { readonly emoji: string; readonly label: string; readonly name: string }
const normalise = (text: string) => text.toLocaleLowerCase("nb").normalize("NFD").replace(/\p{M}/gu, "");

// The fixed system catalog only: personal saved/recent choices never enter this lookup.
const catalog = [...new Map([...reactionEmoji, ["🍻", "Skål"], ["😀", "Stort smil, glad"]] as [string, string][])]
  .map(([emoji, label]) => ({ emoji, label, name: shortNames[emoji]?.[0] ?? normalise(label.split(",")[0]!).replace(/\s+/gu, "_") }));

export function findEmoji(query: string): readonly EmojiChoice[] {
  const needle = normalise(query);
  const rank = (choice: EmojiChoice) => Math.min(...[choice.label, ...(shortNames[choice.emoji] ?? [])]
    .map(name => normalise(name)).map(name => name === needle ? 0 : name.startsWith(needle) ? 1 : name.includes(needle) ? 2 : 3));
  return catalog.filter(choice => rank(choice) < 3).sort((left, right) => rank(left) - rank(right)).slice(0, 8);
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
