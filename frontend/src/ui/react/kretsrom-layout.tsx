import { createContext, useEffect, useId, useLayoutEffect, useState, type ReactNode } from "react";
import { KretsromShell } from "@sproyt/ui/react";
import { useActionMenu } from "./action-menu";
import { Icon } from "./icons";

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
  action?: ReactNode;
  menu?: (open: boolean, close: () => void) => ReactNode;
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
  const menu = useActionMenu(300, "start"), menuId = useId();
  useEffect(() => { menu.hide(); }, [props.roomId, props.showRoom]);
  const title = props.title.replace(/^# /, "#");
  return <KretsromContext.Provider value={{ title, tabs, workshop: beside ? workshop : null }}>
    <KretsromShell view={props.view} masthead={props.masthead} directory={props.directory}
      roomHeader={props.showRoom && <header className="kr-room-header">
        <button type="button" className="kr-back" aria-label={props.backLabel} title={props.backLabel} onClick={props.onBack}><Icon name="chevron-left" /></button>
        <h1 className="kr-room-heading" aria-label={props.title}>
          <button ref={menu.trigger} type="button" className="kr-room-name" aria-label={`Samtaleval for ${props.title}`} title={[props.context, title].filter(Boolean).join(" · ")}
            aria-expanded={menu.open} aria-controls={menuId} onClick={menu.toggle}>
            {props.context && <strong>{props.context}</strong>}<span className="kr-room-title">{title}</span><Icon name="chevron-down" />
          </button>
        </h1>
        <div ref={menu.panel} id={menuId} popover="auto" className="sp-menu sp-action-menu" onKeyDown={menu.onKeyDown}
          onToggle={menu.onToggle}>{props.menu?.(menu.open, menu.close)}</div>
        {props.action}
        <div className="kr-room-tabs" ref={setTabs} />
      </header>}><div className="kr-reading-area"><div className="kr-reading-column">{props.children}</div>
        <div className="kr-workshop-host" hidden={!props.showRoom} ref={setWorkshop} /></div></KretsromShell>
  </KretsromContext.Provider>;
}
