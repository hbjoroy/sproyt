import {forwardRef,useId,type ButtonHTMLAttributes,type HTMLAttributes,type ReactNode} from 'react';

const cx=(...parts:(string|undefined|false)[])=>parts.filter(Boolean).join(' ')||undefined;

export interface PageHeaderProps {title:ReactNode;titleId?:string;onBack?:()=>void;backLabel?:string;actions?:ReactNode;className?:string}
/** The ref is the heading, so the host can announce a new page by focusing it. */
export const PageHeader=forwardRef<HTMLHeadingElement,PageHeaderProps>(function PageHeader({title,titleId,onBack,backLabel='Tilbake',actions,className},ref){
  return <header className={cx('sp-page-header',className)}>
    {onBack&&<button type="button" className="sp-button sp-page-back" data-variant="symbol" aria-label={backLabel} title={backLabel} onClick={onBack}><BackIcon/></button>}
    <h1 ref={ref} id={titleId} tabIndex={-1}>{title}</h1>
    {actions&&<div className="sp-page-actions">{actions}</div>}
  </header>;
});
function BackIcon(){return <svg className="sp-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="m12 4-6 6 6 6"/></svg>;}

export interface SectionProps extends Omit<HTMLAttributes<HTMLElement>,'title'> {title:string;description?:ReactNode;level?:2|3|4;action?:ReactNode}
/** `action` is one quiet command about the whole group, such as editing it or seeing the rest. */
export function Section({title,description,level=3,action,className,children,...props}:SectionProps){
  const Heading=`h${level}` as 'h2'|'h3'|'h4';
  return <section aria-label={title} {...props} className={cx('sp-section',className)}>
    {action?<div className="sp-section-head"><Heading className="sp-section-title">{title}</Heading>{action}</div>:<Heading className="sp-section-title">{title}</Heading>}
    {description&&<p className="sp-help">{description}</p>}
    {children}
  </section>;
}

export interface RowProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>,'title'> {label:string;detail?:string;leading?:ReactNode;trailing?:ReactNode;tone?:'default'|'danger'}
/** A full-width destination or action. The detail describes the name; it is not part of it. */
export const Row=forwardRef<HTMLButtonElement,RowProps>(function Row({label,detail,leading,trailing,tone='default',className,...props},ref){
  const id=useId();
  return <button type="button" aria-label={label} aria-describedby={detail?id:undefined} {...props} ref={ref} className={cx('sp-item',className)} data-tone={tone==='danger'?tone:undefined}>
    {leading&&<span className="sp-item-leading" aria-hidden="true">{leading}</span>}
    <span className="sp-item-copy"><span className="sp-item-label">{label}</span>{detail&&<span className="sp-item-detail" id={id}>{detail}</span>}</span>
    {trailing&&<span className="sp-item-trailing">{trailing}</span>}
    <svg className="sp-icon sp-item-arrow" viewBox="0 0 20 20" aria-hidden="true"><path d="m8 4 6 6-6 6"/></svg>
  </button>;
});

export interface MenuItemProps extends ButtonHTMLAttributes<HTMLButtonElement> {icon?:ReactNode;detail?:ReactNode;tone?:'default'|'danger'}
/** Every item keeps the same icon gutter and text edge, also without an icon. */
export const MenuItem=forwardRef<HTMLButtonElement,MenuItemProps>(function MenuItem({icon,detail,tone='default',className,children,...props},ref){
  return <button type="button" {...props} ref={ref} className={cx('sp-menu-item',className)} data-tone={tone}>
    <span className="sp-menu-icon" aria-hidden="true">{icon}</span><span>{children}</span>{detail!=null&&detail!==false&&<span className="sp-menu-detail">{detail}</span>}
  </button>;
});
