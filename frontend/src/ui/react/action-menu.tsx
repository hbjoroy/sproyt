import { Button } from "@sproyt/ui/react";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type ToggleEvent } from "react";
import { flushSync } from "react-dom";
import { Icon } from "./icons";

/** The native popover keeps a menu above every pane and closes it on a press outside. */
export function useActionMenu(width = 280, align: "start" | "end" = "end") {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const place = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const isOpen = () => !!panel.current?.matches(":popover-open");
  const hide = () => {
    if (isOpen()) panel.current?.hidePopover();
    // The menu may be gone before its own toggle event arrives.
    setOpen(false);
  };
  /** Also hands focus back, so a dialog the item opens returns to the trigger. */
  const close = () => { hide(); trigger.current?.focus({ preventScroll: true }); };
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      // Only a scroll that moves the trigger leaves the menu behind; a new message elsewhere does not.
      const now = trigger.current?.getBoundingClientRect();
      if (event.type === "scroll" && now && now.x === place.current?.x && now.y === place.current.y) return;
      hide();
    };
    // Escape belongs to the menu, and must not also close the page behind it.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || !isOpen()) return;
      event.preventDefault(); event.stopPropagation(); close();
    };
    document.addEventListener("scroll", dismiss, true);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("scroll", dismiss, true);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [open]);
  const toggle = () => {
    const button = trigger.current, menu = panel.current;
    if (!button || !menu) return;
    button.focus({ preventScroll: true });
    if (isOpen()) { menu.hidePopover(); return; }
    const anchor = button.getBoundingClientRect();
    place.current = anchor;
    const size = Math.min(width, window.innerWidth - 16);
    // The items must be in place before the height is measured.
    flushSync(() => setOpen(true));
    menu.style.width = `${size}px`;
    menu.style.left = `${Math.max(8, Math.min(align === "start" ? anchor.left : anchor.right - size, window.innerWidth - size - 8))}px`;
    menu.showPopover();
    const height = menu.getBoundingClientRect().height;
    // Open upwards when the menu does not fit below, so it never covers its own trigger.
    const below = anchor.bottom + 4;
    menu.style.top = `${Math.max(8, below + height + 8 <= window.innerHeight ? below : anchor.top - height - 4 >= 8 ? anchor.top - height - 4 : window.innerHeight - height - 8)}px`;
    menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), summary")].filter(item => item.getClientRects().length);
    if (!items.length) return;
    event.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus({ preventScroll: true });
  };
  return { trigger, panel, open, toggle, hide, close, onKeyDown, onToggle: (event: ToggleEvent<HTMLElement>) => {
    // A dialog opened from the menu reports here too, also through a portal.
    if (event.target === event.currentTarget) setOpen(event.newState === "open");
  } };
}

/** A quiet ⋯ with the actions for one row. The items mount only while the menu is open. */
export function ActionMenu({ label, children, className, width }: {
  readonly label: string; readonly children: (close: () => void) => ReactNode; readonly className?: string; readonly width?: number;
}) {
  const id = useId(), menu = useActionMenu(width);
  return <>
    <Button ref={menu.trigger} variant="symbol" className={`sp-action-menu-trigger${className ? ` ${className}` : ""}`} aria-label={label} title={label}
      aria-expanded={menu.open} aria-controls={id} onClick={menu.toggle}><Icon name="ellipsis" /></Button>
    <div ref={menu.panel} id={id} popover="auto" className="sp-menu sp-action-menu" role="group" aria-label={label}
      onKeyDown={menu.onKeyDown} onToggle={menu.onToggle}>{menu.open && children(menu.close)}</div>
  </>;
}
