import { createContext, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { KretsromShell } from "@sproyt/ui/react";

export const KretsromContext = createContext<{ title: string; tabs: HTMLDivElement | null; workshop: HTMLDivElement | null } | null>(null);

interface Props {
  view: "list" | "detail";
  masthead: ReactNode;
  directory: ReactNode;
  title: string;
  context?: string;
  showRoom: boolean;
  roomId?: string | null;
  backLabel: string;
  onBack(): void;
  actions: ReactNode;
  children: ReactNode;
}

export function KretsromLayout(props: Props) {
  const [tabs, setTabs] = useState<HTMLDivElement | null>(null);
  const [workshop, setWorkshop] = useState<HTMLDivElement | null>(null);
  // The workshop has a column of its own only when there is room beside the
  // conversation. Otherwise it stands above the draft and shares its height.
  const [beside, setBeside] = useState(true);
  useLayoutEffect(() => {
    const app = workshop?.closest(".sp-theme");
    if (!app) return;
    const measure = () => setBeside(app.getBoundingClientRect().width > 900);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(app);
    return () => observer.disconnect();
  }, [workshop]);
  useEffect(() => {
    if (!tabs) return;
    const closeAfterSelection = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('[role="tab"]')) return;
      const details = tabs.closest("details");
      if (details) {
        details.open = false;
        details.querySelector("summary")?.focus();
      }
    };
    tabs.addEventListener("click", closeAfterSelection);
    return () => tabs.removeEventListener("click", closeAfterSelection);
  }, [tabs]);
  const title = props.title.replace(/^# /, "#");
  return <KretsromContext.Provider value={{ title, tabs, workshop: beside ? workshop : null }}>
    <KretsromShell view={props.view} masthead={props.masthead} directory={props.directory}
      roomHeader={props.showRoom && <header className="kr-room-header">
        <button type="button" className="kr-back" onClick={props.onBack}>‹ {props.backLabel}</button>
        <details className="kr-room-options" key={props.roomId} onKeyDown={event => {
          if (event.key === "Escape" && event.currentTarget.open && !document.querySelector("dialog:modal")) {
            event.currentTarget.open = false;
            event.currentTarget.querySelector("summary")?.focus();
          }
        }}>
          <summary aria-label={`Samtaleval for ${props.title}`}>
            {props.context && <strong>{props.context}</strong>}<span className="kr-room-title">{title}</span>
          </summary>
          <div className="kr-room-menu">
            <div ref={setTabs} />
            {props.actions}
          </div>
        </details>
      </header>}><div className="kr-reading-area"><div className="kr-reading-column">{props.children}</div>
        <div className="kr-workshop-host" hidden={!props.showRoom} ref={setWorkshop} /></div></KretsromShell>
  </KretsromContext.Provider>;
}
