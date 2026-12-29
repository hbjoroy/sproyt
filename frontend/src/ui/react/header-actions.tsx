import { Button, MenuItem } from "@sproyt/ui/react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ConnectionLogoMark, type ConnectionHealthState } from "./connection-health";

export interface CompactConversationHeader {
  readonly context?: string;
  readonly title: string;
  readonly onBack: () => void;
  readonly directoryLabel?: string;
  readonly unreadThreadReplies?: number;
}

/** Keep the same controls and open dialogs mounted across compact/list layouts. */
export function HeaderActions({ children, primary, compactActions, compactConversation, navigationKey, onSettings, onLogoPress, logoLabel, onLatest, connection }: {
  readonly children: ReactNode;
  readonly primary?: ReactNode;
  readonly compactActions?: (open: boolean, close: () => void) => ReactNode;
  readonly compactConversation?: CompactConversationHeader;
  readonly navigationKey?: string;
  readonly onSettings: () => void;
  readonly onLogoPress?: () => void;
  readonly logoLabel: string;
  readonly onLatest: () => void;
  readonly connection: ConnectionHealthState;
}) {
  const [conversationOpen, setConversationOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const conversationTrigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  // Only focus that existed can be lost: opening Sprøyt must not mark a button.
  const focused = useRef(false);
  useEffect(() => {
    const remember = () => { focused.current = true; };
    document.addEventListener("focusin", remember, { once: true });
    return () => document.removeEventListener("focusin", remember);
  }, []);
  useEffect(() => {
    setConversationOpen(false);
    if (!focused.current) return;
    const frame = requestAnimationFrame(() => {
      if (document.querySelector("dialog:modal, [data-workspace-page]")) return;
      const active = document.activeElement;
      if (active === document.body || (active instanceof HTMLElement && !active.getClientRects().length))
        trigger.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [navigationKey]);
  useEffect(() => {
    if (!conversationOpen) return;
    const dismiss = (event: PointerEvent | KeyboardEvent) => {
      // A dialog opened from the toolbar owns dismissal until it closes.
      if (document.querySelector("dialog:modal")) return;
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape") return;
        event.preventDefault();
        setConversationOpen(false);
        conversationTrigger.current?.focus({ preventScroll: true });
      } else if (!container.current?.contains(event.target as Node)) {
        setConversationOpen(false);
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    const resized = () => setConversationOpen(false);
    window.addEventListener("resize", resized);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
      window.removeEventListener("resize", resized);
    };
  }, [conversationOpen]);
  return <div className="sp-header-actions" ref={container}>
    <span title={connection.label} className="sp-brand sp-sproyt-brand sp-sproyt-brand-static">
      <img src="/assets/sproyt-wave-icon-512.png" alt="" aria-hidden="true" />
      <ConnectionLogoMark phase={connection.phase} />
      <span className="sp-sproyt-brand-label">Sprøyt</span>
    </span>
    <Button className="sp-sproyt-brand sp-sproyt-brand-action" variant="symbol"
      aria-label={logoLabel} title={`${logoLabel}. ${connection.label}`} aria-describedby={`${id}-connection`}
      disabled={!onLogoPress} onClick={() => { setConversationOpen(false); onLogoPress?.(); }}>
      <img src="/assets/sproyt-wave-icon-512.png" alt="" aria-hidden="true" />
      <ConnectionLogoMark phase={connection.phase} />
    </Button>
    <span className="sp-kretsrom-wordmark" aria-hidden="true">Sprøyt</span>
    {compactConversation && <div className="sp-mobile-conversation-context">
      {compactConversation.directoryLabel && <button type="button" className="sp-kretsrom-directory" onClick={compactConversation.onBack}>
        <span aria-hidden="true">‹ </span>{compactConversation.directoryLabel}
      </button>}
      <button ref={conversationTrigger} type="button" className="sp-mobile-conversation-title"
        aria-expanded={conversationOpen} aria-controls={`${id}-conversation-name`}
        aria-label={`${compactConversation.context ? `${compactConversation.context}, ` : ""}${compactConversation.title}. Vis fullt namn og samtaleval.${compactConversation.unreadThreadReplies ? ` ${compactConversation.unreadThreadReplies} uleste svar i trådar.` : ""}`}
        title={[compactConversation.context, compactConversation.title].filter(Boolean).join(" · ")}
        onClick={() => setConversationOpen(value => !value)}>
        <span className="sp-mobile-conversation-identity">
          {compactConversation.context && <span className="sp-mobile-context-name">{compactConversation.context}</span>}
          <span className="sp-mobile-conversation-short-name">{compactConversation.title}</span>
        </span>
        <span className="sp-conversation-disclosure-mark" aria-hidden="true">⌄</span>
        {!!compactConversation.unreadThreadReplies && <span className="sp-conversation-thread-indicator"
          aria-label={`${compactConversation.unreadThreadReplies} uleste svar i trådar`}>{compactConversation.unreadThreadReplies > 99 ? "99+" : compactConversation.unreadThreadReplies}</span>}
      </button>
      <div id={`${id}-conversation-name`} className="sp-mobile-conversation-name" role="group" aria-label="Samtaleinformasjon" hidden={!conversationOpen}>
        {compactConversation.context && <span>{compactConversation.context}</span>}
        <strong>{compactConversation.title}</strong>
        <MenuItem onClick={() => { setConversationOpen(false); onLatest(); }}>Gå til siste</MenuItem>
        {compactActions?.(conversationOpen, () => { setConversationOpen(false); conversationTrigger.current?.focus({ preventScroll: true }); })}
      </div>
    </div>}
    <span id={`${id}-connection`} className="sp-sr" role="status">{connection.label}</span>
    <div className="sp-header-primary">{primary}
    <Button className="sp-header-toggle" variant="quiet" ref={trigger}
      aria-label="Innstillingar" title="Innstillingar" onClick={() => { setConversationOpen(false); onSettings(); }}>
      <svg className="sp-settings-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 3-.6 2.5-2 .9L4.2 5 2.5 8l1.8 1.7-.2 2.2L2 13l1.7 3 2.5-.6 1.8 1.3.2 2.6h3.5l.8-2.4 2.1-.8 2.1 1.3 1.8-3-1.8-1.8.2-2.1L21 9.3l-1.8-3-2.5.6-1.8-1.3L14.5 3Z" /><circle cx="11.5" cy="11.2" r="3.2" /></svg>
      <span className="sp-header-toggle-label">Innstillingar</span></Button></div>
    <div hidden className="sp-header-destination-hosts">
      {children}
    </div>
  </div>;
}
