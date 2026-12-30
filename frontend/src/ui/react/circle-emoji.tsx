import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { emojiName, emojiNames, type CircleEmoji, type CircleEmojis, type CircleEmojiStore } from "../../circle-emojis";
import type { CatalogEmoji } from "../../emoji-catalog";

export function useCircleEmojiSet(store: CircleEmojiStore, circleId: string): CircleEmojis {
  const read = () => store.get(circleId);
  return useSyncExternalStore(store.subscribe, read, read);
}

/** What an open conversation can do with the emojis its circle has made, and those that are shared with everyone. */
export interface CircleEmojiTools {
  readonly set: CircleEmojis;
  refresh(): void;
  miss(name: string): void;
  /** Opens the workshop, and hands back the new emoji when it is saved. Only a circle has one. */
  create?: ((done: (emoji: string) => void) => void) | undefined;
}

export const circleEmojiTools = (store: CircleEmojiStore, circleId: string, create: CircleEmojiTools["create"]): CircleEmojiTools => ({
  set: store.get(circleId), create, refresh: () => { void store.refresh(circleId); }, miss: name => store.miss(circleId, name)
});

const spoken = (name: string) => { const text = name.replace(/[-_]+/gu, " ").trim(); return text.charAt(0).toLocaleUpperCase("nn") + text.slice(1); };
export interface DrawnEmoji extends CatalogEmoji { readonly image: string; readonly words: string }
export const drawnEmoji = ({ name, words, image }: CircleEmoji): DrawnEmoji => ({ emoji: `:${name}:`, name, label: spoken(name), words, image });

/** An emoji another circle keeps to itself has no picture here, so it is not offered here either. */
export const usableEmoji = (tools: CircleEmojiTools | undefined) => (emoji: string): boolean => {
  const name = emojiName(emoji);
  return name === undefined || Boolean(tools?.set.emojis.some(item => item.name === name));
};

const CircleEmojiContext = createContext<CircleEmojiTools | undefined>(undefined);
export const useCircleEmoji = () => useContext(CircleEmojiContext);

export function CircleEmojiProvider({ store, circleId, create, children }: {
  store: CircleEmojiStore; circleId: string; create: CircleEmojiTools["create"]; children: ReactNode;
}) {
  const set = useCircleEmojiSet(store, circleId);
  useEffect(() => { void store.refresh(circleId); }, [store, circleId]);
  const tools = useMemo(() => circleEmojiTools(store, circleId, create), [store, circleId, create, set]);
  return <CircleEmojiContext.Provider value={tools}>{children}</CircleEmojiContext.Provider>;
}

/** The size is on the element itself, so the drawing stays small even where a stylesheet is missing. */
export function EmojiImage({ image, name, size = 20 }: { image: string; name: string; size?: number }) {
  return <img className="sp-emoji-image" src={image} width={size} height={size} alt={`:${name}:`} title={`:${name}:`} draggable={false} />;
}

/** Shows any emoji. A name that is unknown here stays as the text it is. */
export function EmojiGlyph({ emoji }: { emoji: string }) {
  const tools = useCircleEmoji(), name = emojiName(emoji);
  const found = name === undefined ? undefined : tools?.set.emojis.find(item => item.name === name);
  const unknown = name !== undefined && tools?.set.ready && !found ? name : undefined;
  useEffect(() => { if (unknown) tools?.miss(unknown); }, [unknown]);
  return found ? <EmojiImage image={found.image} name={found.name} /> : <>{emoji}</>;
}
/** Read aloud without the colons. */
export const emojiText = (emoji: string): string => { const name = emojiName(emoji); return name ? spoken(name) : emoji; };

type Node = { type: string; value?: string; children?: Node[]; data?: { hName: string; hProperties: object };
  position?: { start: { offset?: number }; end: { offset?: number } } };
const literal = new Set(["link", "linkReference", "image", "imageReference", "inlineCode", "code", "html"]);
/** Turns `:name:` in ordinary text into an element that `EmojiGlyph` shows. Code, links and `\\:name:` stay as written. */
export function circleEmojiPlugin(source: string) {
  function transform(node: Node) {
    if (!node.children || literal.has(node.type)) return;
    node.children = node.children.flatMap(child => {
      if (child.type !== "text" || !child.value) { transform(child); return [child]; }
      const text = child.value, result: Node[] = [];
      const raw = child.position ? source.slice(child.position.start.offset, child.position.end.offset) : "";
      const written = raw.includes("\\:") ? [...raw.matchAll(/(\\*):([\p{Alphabetic}\p{N}_-]+):/gu)] : [];
      let cursor = 0, end = 0;
      for (const match of text.matchAll(emojiNames)) {
        const at = written.findIndex((token, index) => index >= cursor && token[2] === match[1]);
        if (at >= 0) { cursor = at + 1; if (written[at]![1]!.length % 2) continue; }
        if (match.index > end) result.push({ type: "text", value: text.slice(end, match.index) });
        result.push({ type: "circleEmoji", data: { hName: "sproyt-emoji", hProperties: { name: match[1]! } }, children: [{ type: "text", value: match[0] }] });
        end = match.index + match[0].length;
      }
      if (!result.length) return [child];
      if (end < text.length) result.push({ type: "text", value: text.slice(end) });
      return result;
    });
  }
  return () => transform;
}
