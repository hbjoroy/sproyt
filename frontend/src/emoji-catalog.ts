import rows from "./emoji-catalog.json";

/*!
 * Emoji names and search words: Unicode CLDR, Copyright © 1991-2026 Unicode, Inc., Unicode License v3
 * (https://www.unicode.org/license.txt), and emojibase, Copyright © 2017 Miles Johnson, MIT License.
 * Both notices in full: frontend/licenses/emoji-catalog.txt
 */

export interface CatalogEmoji { readonly emoji: string; readonly label: string; readonly name: string; readonly image?: string }

// CLDR describes the picture. These are the words people actually look for, best match first.
const everyday: Readonly<Record<string, string>> = {
  "👍": "bra ja tommel yes", "👎": "nei dårleg", "❤️": "hjarte glad love kjærleik", "🔥": "eld bål flamme", "😂": "ler latter", "🤣": "ler latter",
  "🎉": "hurra gratulerer party", "🥳": "hurra bursdag gratulerer", "🎂": "bursdag gratulerer", "😮": "wow oi overraska", "🙏": "takk please thanks",
  "👏": "applaus bra", "💯": "hundre perfekt", "✅": "ferdig ok yes check sjekk", "❌": "nei feil", "👀": "ser", "☕": "kaffi", "🍰": "kake",
  "🌊": "sjø bølgje", "💧": "sprøyt drope", "🚶": "tur gå", "🌞": "sun sol", "☀️": "sol sun", "💪": "sterk", "🤗": "klem hug", "👋": "hei hello ha det",
  "🍻": "skål cheers øl", "🥂": "skål", "😎": "kul cool", "😊": "smile glad smil", "😀": "glad smil", "😢": "trist gråt", "😭": "gråt trist", "🤔": "tenkjer lurer",
  "🇳🇴": "noreg norge", "🏡": "hytte heim", "🏠": "heim hus", "🛖": "hytte", "🪵": "ved bål", "🥐": "kanelbolle bolle", "🧇": "vaffel", "🎿": "ski", "⛷️": "slalåm ski",
  "🥾": "fjelltur tur", "⛰️": "fjell", "🏔️": "snø fjell", "🌧️": "regn", "🤒": "sjuk", "🤧": "sjuk forkjøla", "🐛": "feil", "🤷": "veit ikkje", "🫶": "glad i"
};
// CLDR's Nynorsk name is not a word for the first, and not what people say for the second.
const renamed: Readonly<Record<string, string>> = { "🎉": "feiring", "🔥": "flamme" };

const capital = (text: string) => text.charAt(0).toLocaleUpperCase("nb") + text.slice(1);
const plain = (text: string) => text.toLocaleLowerCase("nb").normalize("NFD").replace(/\p{M}/gu, "");

interface Entry extends CatalogEmoji { readonly group: number; readonly words: string; readonly codes: string }
const entries: readonly Entry[] = (rows as [string, string, string, string, number][]).map(([emoji, name, words, codes, group]) => {
  const label = capital(renamed[emoji] ?? name);
  return { emoji, label, words, codes, group, name: codes.split(" ").find(code => /^\p{L}/u.test(code)) || codes.split(" ")[0] || plain(label).replace(/[^\p{L}\p{N}]+/gu, "_") };
});
const byEmoji = new Map(entries.map(entry => [entry.emoji, entry]));

/** Falls back to the emoji itself, such as one with a skin tone. */
export const emojiLabel = (emoji: string) => byEmoji.get(emoji)?.label ?? emoji;
export const emojiItem = (emoji: string): readonly [string, string] => [emoji, emojiLabel(emoji)];
export const catalogEmoji = (emoji: string): CatalogEmoji => byEmoji.get(emoji) ?? { emoji, label: emoji, name: emoji };

const titles: ReadonlyArray<readonly [group: number, label: string, icon: string]> = [
  [0, "Fjes", "😀"], [1, "Folk", "👋"], [3, "Dyr og natur", "🐻"], [4, "Mat og drikke", "🍔"], [5, "Reise og stader", "⛰️"],
  [6, "Aktivitetar", "⚽"], [7, "Ting", "💡"], [8, "Symbol", "💛"], [9, "Flagg", "🇳🇴"]
];
export const emojiGroups = titles.map(([id, label, icon]) => ({
  label, icon, items: entries.filter(entry => entry.group === id).map(entry => [entry.emoji, entry.label] as const)
}));

interface Indexed { readonly entry: CatalogEmoji; readonly codes: readonly string[]; readonly first: readonly string[]; readonly name: readonly string[]; readonly words: readonly string[]; readonly codeWords: readonly string[] }
let index: readonly Indexed[] | undefined;
const split = (text: string) => plain(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const indexed = (entry: CatalogEmoji & { readonly words: string }, codes: string, first = ""): Indexed =>
  ({ entry, codes: plain(codes).split(" "), first: split(first), name: split(entry.label), words: split(entry.words), codeWords: split(codes) });

/** Exact words first, then the start of a word, then a part of one: "fjell" also finds "snøfjell". */
function rank(item: Indexed, word: string): number {
  if (item.codes.includes(word) || (item.name[0] === word && item.name.length === 1)) return 0;
  if (item.first.includes(word)) return item.first.indexOf(word) / 100;
  if (item.name.includes(word)) return 1;
  if (item.words.includes(word)) return 2;
  const starts = (text: string) => text.startsWith(word);
  if (item.codes.some(starts)) return 2.4;
  if (item.codeWords.includes(word)) return 2.5;
  if (item.first.some(starts) || item.name.some(starts)) return 3;
  if (item.words.some(starts)) return 4;
  return word.length > 2 && [...item.name, ...item.words].some(text => text.includes(word)) ? 5 : Infinity;
}

/** `weight` lifts the person's own emojis among equally good matches. `drawn` are the circle's own, and come first among them. */
export function searchEmoji(query: string, weight: (emoji: string) => number = () => 0,
  drawn: ReadonlyArray<CatalogEmoji & { readonly words: string }> = []): readonly CatalogEmoji[] {
  const words = plain(query).split(/[\s:_]+/u).filter(Boolean);
  if (!words.length) return [];
  index ??= entries.map(entry => indexed(entry, entry.codes, everyday[entry.emoji]));
  const code = plain(query).trim().replace(/^:|:$/gu, "");
  return [...drawn.map(entry => indexed(entry, entry.name)), ...index].map((item, order) => ({
    entry: item.entry, order,
    score: item.codes.includes(code) ? -1 : Math.max(...words.map(word => rank(item, word)))
  })).filter(item => item.score < Infinity)
    .sort((left, right) => left.score - right.score || weight(right.entry.emoji) - weight(left.entry.emoji) || left.order - right.order)
    .map(item => item.entry);
}
