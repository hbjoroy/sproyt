import { openReactionPicker, type EmojiItem, type ReactionPickerOptions } from "@sproyt/ui/react";
import { emojiGroups, emojiItem, searchEmoji } from "../../emoji-catalog";
import { steadyEmoji, type PersonalEmoji } from "../../personal-emoji";
import { pastedEmoji } from "../../saved-emojis";
import { drawnEmoji, usableEmoji, type CircleEmojiTools } from "./circle-emoji";

/** One picker and one memory for reactions and for writing. `circle` adds those the circle has made and those shared with everyone. */
export function openEmojiPicker(anchor: HTMLElement, memory: PersonalEmoji, circle: CircleEmojiTools | undefined,
  options: Pick<ReactionPickerOptions, "title" | "closeLabel" | "view" | "selected" | "beside" | "keep" | "onSelect" | "onClose">): () => void {
  memory.refresh();
  circle?.refresh();
  const drawn = (circle?.set.emojis ?? []).map(drawnEmoji), usable = usableEmoji(circle), create = circle?.create;
  const drawnItems = new Map(drawn.map(({ emoji, label, image }): [string, EmojiItem] => [emoji, [emoji, label, image]]));
  const item = (emoji: string): EmojiItem => drawnItems.get(emoji) ?? emojiItem(emoji);
  const made = (own: boolean) => (circle?.set.emojis ?? []).filter(entry => entry.own === own).map(entry => item(`:${entry.name}:`));
  const shared = made(false);
  return openReactionPicker(anchor, {
    ...options,
    steady: steadyEmoji.map(item),
    own: memory.own(usable).map(item),
    groups: [
      { label: "Mest brukt", icon: "🕘", items: memory.mostUsed(24, usable).map(item) },
      ...(create ? [{ label: "Frå kretsen", icon: "⭐", items: made(true), action: { label: "Lag emoji", run: () => create(options.onSelect) } }] : []),
      ...(shared.length ? [{ label: "For alle", icon: "🤝", items: shared }] : []),
      ...emojiGroups
    ],
    find: query => {
      // A pasted emoji is its own answer, also with a skin tone the catalogue does not list.
      const whole = pastedEmoji(query);
      return whole ? [emojiItem(whole)] : searchEmoji(query, emoji => memory.weight(emoji), drawn).slice(0, 64).map(found => item(found.emoji));
    },
    pins: {
      label: "Fest reaksjonar", doneLabel: "Ferdig", hint: "Vel dei som alltid skal ligge blant dine tre.",
      has: emoji => memory.pins().includes(emoji), toggle: emoji => memory.togglePin(emoji)
    },
    moreLabel: "Fleire emoji", searchLabel: "Finn emoji", searchPlaceholder: "Søk, til dømes hund", emptyLabel: "Ingen treff. Prøv eit anna ord."
  });
}
