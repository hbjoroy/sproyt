import { Button, Dialog, Status } from "@sproyt/ui/react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { openEmojiPicker } from "./emoji-picker";
import { EmojiGlyph, emojiText, type CircleEmojiTools } from "./circle-emoji";
import type { PersonalEmoji } from "../../personal-emoji";
import type { ChatMessage } from "../../types";

export interface PreviewReaction {
  readonly emoji: string;
  readonly count: number;
  readonly reactedByMe: boolean;
  readonly names: readonly string[];
}

export interface PreviewReactionHost {
  readonly emoji: PersonalEmoji;
  readonly reactions: (messageId: string) => readonly PreviewReaction[];
  readonly reactionError: (messageId: string) => string | undefined;
  readonly toggleReaction: (messageId: string, emoji: string) => void;
}

function ReactionBadge({ reaction, onToggle, onPointerDown }: {
  readonly reaction: PreviewReaction;
  readonly onToggle: () => void;
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
}) {
  const [tipOpen, setTipOpen] = useState(false);
  const tipId = useId();
  const badge = useRef<HTMLSpanElement>(null);
  const suppressClick = useRef(false);
  useEffect(() => {
    if (!tipOpen) return;
    const dismiss = (event: PointerEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent) {
        if (event.key === "Escape") setTipOpen(false);
      } else if (!badge.current?.contains(event.target as Node)) setTipOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, [tipOpen]);
  const names = reaction.names.length ? reaction.names.join(", ") : "Ingen namn tilgjengelege";
  return <span ref={badge} className="sp-reaction-badge-wrap"
    onMouseEnter={() => setTipOpen(true)}
    onMouseLeave={() => setTipOpen(false)}
    onContextMenu={event => {
      event.preventDefault();
      suppressClick.current = true;
      window.setTimeout(() => { suppressClick.current = false; }, 500);
      setTipOpen(true);
    }}>
    <Button aria-pressed={reaction.reactedByMe} aria-describedby={tipOpen ? tipId : undefined}
      onPointerDown={onPointerDown} aria-label={`${emojiText(reaction.emoji)}: ${reaction.count} reaksjonar`}
      onFocus={() => setTipOpen(true)} onBlur={() => setTipOpen(false)}
      onClick={() => { if (!suppressClick.current) onToggle(); }}><span className="sp-reaction-count"><EmojiGlyph emoji={reaction.emoji} /> {reaction.count}</span></Button>
    {tipOpen && <span id={tipId} role="tooltip" className="sp-reaction-tooltip">
      <strong aria-hidden="true"><EmojiGlyph emoji={reaction.emoji} /></strong> {names}
    </span>}
  </span>;
}

// An empty Composer collapses its tool row on blur. Keep pointerdown from
// moving focus until click, so reflow cannot move the target before pointerup.
// Keyboard focus and touch scrolling remain native.
function keepPointerTarget(event: ReactPointerEvent<HTMLElement>): void {
  if (event.pointerType === "mouse" && event.button === 0) event.preventDefault();
}

/** Presentation only: all counts, identities and mutations remain host-owned. */
export function PreviewReactionActions({ message, open, primaryAction, overflowActions }: {
  message: ChatMessage; host: PreviewReactionHost; open: (message: ChatMessage, anchor: HTMLElement) => void;
  primaryAction?: ReactNode; overflowActions?: (close: () => void, open: boolean) => ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const hasOverflow = Boolean(overflowActions);
  useEffect(() => { if (!hasOverflow) setMenuOpen(false); }, [hasOverflow]);
  if (message.deleted_at) return null;
  return <>
    <div className="sp-message-primary-actions">
      <Button className="sp-message-symbol" variant="quiet" aria-label="Legg til reaksjon" title="Legg til reaksjon"
        onPointerDown={keepPointerTarget} onClick={event => open(message, event.currentTarget)}><span aria-hidden="true">♡</span><span className="sp-kretsrom-action-label">Reager</span></Button>
      {primaryAction}
      {hasOverflow && <Button className="sp-message-symbol" variant="quiet" aria-label="Fleire meldingsval" title="Fleire meldingsval"
        onPointerDown={keepPointerTarget} onClick={() => setMenuOpen(true)}><span className="kr-mobile-more-label">Fleire</span><span aria-hidden="true">⋯</span></Button>}
      <Dialog open={menuOpen && hasOverflow} title="Meldingsval" closeLabel="Lukk meldingsvala" onClose={() => setMenuOpen(false)}>
        <div className="sp-message-menu-dialog">
        {overflowActions?.(() => setMenuOpen(false), menuOpen)}
        </div>
      </Dialog>
    </div>
  </>;
}

/** Reaction counts, participant details and failures remain host-owned. */
export function PreviewMessageReactions({ message, host }: { message: ChatMessage; host: PreviewReactionHost }) {
  if (message.deleted_at) return null;
  const reactions = host.reactions(message.id).filter(reaction => reaction.count > 0);
  const error = host.reactionError(message.id);
  if (!reactions.length && !error) return null;
  return <div className="sp-message-reaction-row">
    {reactions.map(reaction => <ReactionBadge key={reaction.emoji} reaction={reaction}
      onPointerDown={keepPointerTarget} onToggle={() => {
        if (!reaction.reactedByMe) host.emoji.remember(reaction.emoji);
        host.toggleReaction(message.id, reaction.emoji);
      }} />)}
    {error && <Status tone="error">{error}</Status>}
  </div>;
}

export function createPreviewReactionPicker(host: PreviewReactionHost, circle: () => CircleEmojiTools | undefined = () => undefined) {
  let open: { readonly message: string; readonly close: () => void } | undefined;
  const mine = (message: ChatMessage, emoji: string) => host.reactions(message.id).some(item => item.emoji === emoji && item.reactedByMe);
  return {
    close() { open?.close(); },
    open(message: ChatMessage, anchor: HTMLElement, done?: () => void) {
      const again = open?.message === message.id;
      open?.close();
      if (message.deleted_at || again) return () => {};
      // Give touch and long-press the same visible focus-return target as the keyboard.
      const control = anchor.matches("button") ? anchor : anchor.querySelector("button");
      if (control instanceof HTMLElement) control.focus({ preventScroll: true });
      // On a phone the row floats over the message, and the message's own actions stay in reach.
      const actions = anchor.closest<HTMLElement>("[data-mobile-actions]");
      const phone = actions?.querySelector(".kr-mobile-menu-trigger")?.getClientRects().length;
      // Beside a long message the row would open far from the press.
      const row = anchor.closest<HTMLElement>("[data-message-id]");
      const beside = phone ? actions : row && row.getBoundingClientRect().height < 180 ? row : null;
      open = { message: message.id, close: openEmojiPicker(anchor, host.emoji, circle(), {
        title: "Reager på meldinga", closeLabel: "Lukk reaksjonsveljaren",
        ...(beside && { beside }), ...(phone && actions && { keep: actions }),
        selected: emoji => mine(message, emoji),
        onSelect: emoji => {
          if (!mine(message, emoji)) host.emoji.remember(emoji);
          host.toggleReaction(message.id, emoji);
          done?.();
        },
        onClose: () => { open = undefined; }
      }) };
      const opened = open;
      return () => { if (open === opened) open.close(); };
    }
  };
}
