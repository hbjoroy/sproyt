import { openReactionPicker, type ReactionPickerOptions } from "@sproyt/ui/react";
import { emojiGroups, emojiItem, searchEmoji } from "../../emoji-catalog";
import { steadyEmoji, type PersonalEmoji } from "../../personal-emoji";
import { pastedEmoji } from "../../saved-emojis";

/** One picker and one memory for reactions and for writing. */
export function openEmojiPicker(anchor: HTMLElement, memory: PersonalEmoji,
  options: Pick<ReactionPickerOptions, "title" | "closeLabel" | "view" | "selected" | "beside" | "keep" | "onSelect" | "onClose">): () => void {
  memory.refresh();
  return openReactionPicker(anchor, {
    ...options,
    steady: steadyEmoji.map(emojiItem),
    own: memory.own().map(emojiItem),
    groups: [{ label: "Mest brukt", icon: "🕘", items: memory.mostUsed().map(emojiItem) }, ...emojiGroups],
    find: query => {
      // A pasted emoji is its own answer, also with a skin tone the catalogue does not list.
      const whole = pastedEmoji(query);
      return whole ? [emojiItem(whole)] : searchEmoji(query, emoji => memory.weight(emoji)).slice(0, 64).map(item => [item.emoji, item.label] as const);
    },
    pins: {
      label: "Fest reaksjonar", doneLabel: "Ferdig", hint: "Vel dei som alltid skal ligge blant dine tre.",
      has: emoji => memory.pins().includes(emoji), toggle: emoji => memory.togglePin(emoji)
    },
    moreLabel: "Fleire emoji", searchLabel: "Finn emoji", searchPlaceholder: "Søk, til dømes hund", emptyLabel: "Ingen treff. Prøv eit anna ord."
  });
}
