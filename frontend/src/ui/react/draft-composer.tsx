import { KretsromContext } from "./kretsrom-layout";
import { Button, KretsromComposerRow, type Composer } from "@sproyt/ui/react";
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps } from "react";

/** Application-owned composition keeps attachments and text in one draft.
 * The library's visual vocabulary is retained; tools open only on request. */
export function DraftComposer({ value, onChange, onSend, label, leading, tools,
  toolsLabel = "Skriveverktøy", placeholder, hint,
  disabled = false, busy = false, error, sendOnEnter = false,
  hasAttachments = false, reviewing = false }: ComponentProps<typeof Composer> & { hasAttachments?: boolean; reviewing?: boolean }) {
  const kretsrom = useContext(KretsromContext);
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  const resize = () => {
    const element = field.current;
    if (!element || !element.clientWidth || !element.getClientRects().length) return;
    const available = window.visualViewport?.height ?? window.innerHeight;
    const style = getComputedStyle(element);
    const minHeight = parseFloat(style.minHeight);
    const fourLines = 4 * parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const maxHeight = Math.min(fourLines, Math.max(76, available * .32));
    element.style.height = "0px";
    const height = Math.max(minHeight, Math.min(element.scrollHeight, maxHeight));
    element.style.height = `${height}px`;
    // On a very short screen the rows above can leave less than that. Send
    // must stay on the screen, so the field gives up the difference.
    const screen = element.closest(".sp-theme")?.getBoundingClientRect();
    const hidden = screen && element.form
      ? element.getBoundingClientRect().bottom + parseFloat(getComputedStyle(element.form).paddingBottom) + 5 - screen.bottom : 0;
    if (hidden > 0) element.style.height = `${Math.max(minHeight, height - hidden)}px`;
  };
  useLayoutEffect(resize, [value]);
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    let width = -1;
    let room = -1;
    const pane = element.closest(".sp-channel-pane, .sp-thread-pane");
    let frame = 0;
    const scheduleResize = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; resize(); });
    };
    const observer = new ResizeObserver(entries => {
      const paneEntry = entries.find(entry => entry.target === pane);
      if (paneEntry && paneEntry.contentRect.height !== room) {
        room = paneEntry.contentRect.height;
        if (room > 0) scheduleResize();
      }
      const own = entries.find(entry => entry.target === element);
      const next = own ? own.contentRect.width : width;
      if (next !== width) {
        width = next;
        // Do not change the observed textarea in its notification callback.
        // Remember hidden width so showing a preserved draft measures it again.
        if (next > 0) scheduleResize();
      }
    });
    observer.observe(element);
    if (pane) observer.observe(pane);
    window.visualViewport?.addEventListener("resize", scheduleResize);
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      window.visualViewport?.removeEventListener("resize", scheduleResize);
    };
  }, []);
  // The tool tray is an intentional expansion. Once its draft has been sent
  // or cleared, return the compact, one-line composer without hiding any
  // attachment or reply context above it.
  useEffect(() => {
    if (!value.trim() && !hasAttachments && !busy) setToolsOpen(false);
  }, [value, hasAttachments, busy]);
  const submit = () => {
    if (!disabled && !busy && !reviewing && (value.trim() || hasAttachments)) onSend(value.trim());
  };
  const fieldElement = <textarea ref={field} id={id} className="sp-textarea" rows={1} value={value}
      onChange={event => onChange(event.currentTarget.value)} placeholder={placeholder ?? (kretsrom ? `Skriv i ${kretsrom.title} …` : "Skriv ei melding …")}
      disabled={disabled || busy} aria-describedby={`${id}-help`} aria-invalid={Boolean(error) || undefined}
      onKeyDown={event => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229
          && (event.ctrlKey || event.metaKey || (sendOnEnter && !event.shiftKey))) {
          event.preventDefault(); submit();
        }
      }} />;
  const toolButton = tools && <Button variant="quiet" aria-label={toolsLabel} title={toolsLabel} aria-controls={`${id}-tools`}
        aria-expanded={toolsOpen} onClick={() => setToolsOpen(open => !open)}>＋</Button>;
  const sendButton = <Button type="submit" variant="primary" disabled={disabled || reviewing || (!value.trim() && !hasAttachments)} busy={busy}
        aria-label={hasAttachments && !value.trim() ? "Send vedlegg" : "Send ↑"} title="Send melding">
        <span aria-hidden="true">{busy ? "…" : "↑"}</span>
      </Button>;
  return <form className="sp-composer sp-draft-composer" data-tools-open={toolsOpen || undefined}
    onSubmit={event => { event.preventDefault(); submit(); }}>
    <div className="sp-draft-context">{leading}</div>
    <label className="sp-label" htmlFor={id}>{label}</label>
    {kretsrom ? <KretsromComposerRow tools={toolButton} send={sendButton}>{fieldElement}</KretsromComposerRow> : fieldElement}
    <span id={`${id}-help`} className={`sp-help sp-draft-help${error ? " sp-error" : ""}`} role={error ? "alert" : undefined}>{error || hint}</span>
    {!kretsrom && <div className="sp-composer-footer">
      {toolButton}
      {sendButton}
    </div>}
    {tools && <div id={`${id}-tools`} className="sp-composer-tools" hidden={!toolsOpen}>{tools}</div>}
  </form>;
}
