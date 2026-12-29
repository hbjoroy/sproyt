/*
 * Rebuilds src/emoji-catalog.json: every emoji phones could draw by Emoji 15.1, with Norwegian
 * names and search words. The sources are large and only needed here, so they are not dependencies:
 *
 *   npm install --no-save --prefix <folder> cldr-annotations-full@49.1.0 emojibase-data@18.0.0
 *   node scripts/emoji-catalog.mjs <folder>/node_modules
 */
import { readFileSync, writeFileSync } from "node:fs";

const source = process.argv[2];
if (!source) throw new Error("Usage: node scripts/emoji-catalog.mjs <node_modules with the sources>");
const read = path => JSON.parse(readFileSync(`${source}/${path}`, "utf8"));
const annotations = language => read(`cldr-annotations-full/annotations/${language}/annotations.json`).annotations.annotations;
const nynorsk = annotations("nn"), bokmal = annotations("no");
const shortcodes = read("emojibase-data/en/shortcodes/github.json");
const plain = emoji => emoji.replace(/\ufe0f/gu, "");
const words = text => text.toLocaleLowerCase("nb").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

const rows = read("emojibase-data/nb/data.json")
  // Group 2 holds skin tones and hair, which are not emojis on their own.
  .filter(item => item.group !== undefined && item.group !== 2 && item.version <= 15.1)
  .map(item => {
    const nn = nynorsk[item.emoji] ?? nynorsk[plain(item.emoji)], no = bokmal[item.emoji] ?? bokmal[plain(item.emoji)];
    const name = (nn?.tts ?? no?.tts ?? [item.label])[0];
    const known = new Set(words(name));
    const search = [...new Set([...(nn?.default ?? []), ...(no?.default ?? []), ...(no?.tts ?? []), item.label, ...(item.tags ?? [])].flatMap(words))]
      .filter(word => !known.has(word) && word.length > 1);
    return [item.emoji, name, search.join(" "), [shortcodes[item.hexcode] ?? shortcodes[item.hexcode.replace(/-FE0F$/u, "")] ?? []].flat().join(" "), item.group];
  });
writeFileSync(new URL("../src/emoji-catalog.json", import.meta.url), `[\n${rows.map(row => JSON.stringify(row)).join(",\n")}\n]\n`);
console.log(`${rows.length} emojis`);
