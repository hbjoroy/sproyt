import {forwardRef,useId,useState,type FormHTMLAttributes,type InputHTMLAttributes,type ReactNode,type SelectHTMLAttributes,type TextareaHTMLAttributes} from 'react';

const cx=(...parts:(string|undefined|false)[])=>parts.filter(Boolean).join(' ')||undefined;
interface FieldText {label:string;hint?:string;error?:string}

/** One vertical rhythm for labels, controls and actions. */
export const Form=forwardRef<HTMLFormElement,FormHTMLAttributes<HTMLFormElement>>(function Form({className,...props},ref){
  return <form {...props} ref={ref} className={cx('sp-form',className)}/>;
});

function Field({id,label,hint,error,children}:FieldText&{id:string;children:ReactNode}){
  return <div className="sp-field"><label className="sp-label" htmlFor={id}>{label}</label>{children}
    {(error||hint)&&<p id={id+'-help'} className={cx('sp-help',!!error&&'sp-error')} role={error?'alert':undefined}>{error||hint}</p>}
  </div>;
}
const described=(id:string,own:string|undefined,note:string|undefined)=>cx(own,note?id+'-help':undefined);

export interface SelectFieldProps extends SelectHTMLAttributes<HTMLSelectElement>,FieldText {}
export const SelectField=forwardRef<HTMLSelectElement,SelectFieldProps>(function SelectField({label,hint,error,id,className,...props},ref){
  const generated=useId(),key=id||generated;
  return <Field id={key} label={label} hint={hint} error={error}>
    <select {...props} ref={ref} id={key} className={cx('sp-select',className)} aria-invalid={!!error||undefined}
      aria-describedby={described(key,props['aria-describedby'],error||hint)}/>
  </Field>;
});

export interface TextAreaFieldProps extends TextareaHTMLAttributes<HTMLTextAreaElement>,FieldText {}
export const TextAreaField=forwardRef<HTMLTextAreaElement,TextAreaFieldProps>(function TextAreaField({label,hint,error,id,className,rows=3,...props},ref){
  const generated=useId(),key=id||generated;
  return <Field id={key} label={label} hint={hint} error={error}>
    <textarea {...props} rows={rows} ref={ref} id={key} className={cx('sp-textarea',className)} aria-invalid={!!error||undefined}
      aria-describedby={described(key,props['aria-describedby'],error||hint)}/>
  </Field>;
});

export interface FileFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>,'type'>,FieldText {buttonLabel?:string;emptyLabel?:string}
/** The native input covers the visible parts, so the browser owns the file dialog, drops and focus while the words stay ours. */
export const FileField=forwardRef<HTMLInputElement,FileFieldProps>(function FileField({label,hint,error,id,className,buttonLabel='Vel fil',emptyLabel='Ingen fil vald',onChange,...props},ref){
  const generated=useId(),key=id||generated;
  const [chosen,setChosen]=useState('');
  return <Field id={key} label={label} hint={hint} error={error}>
    <div className="sp-file-box"><span className="sp-file-button" aria-hidden="true">{buttonLabel}</span>
      <span className="sp-file-name" aria-hidden="true">{chosen||emptyLabel}</span>
      <input {...props} type="file" ref={ref} id={key} className={cx('sp-file',className)} aria-invalid={!!error||undefined}
        onChange={event=>{setChosen(Array.from(event.target.files??[],file=>file.name).join(', '));onChange?.(event);}}
        aria-describedby={described(key,props['aria-describedby'],error||hint)}/></div>
  </Field>;
});

export interface CheckFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>,'type'> {label:string;hint?:string;toggle?:boolean}
/** `toggle` is for a choice that takes effect at once; use a checkbox when a form is saved afterwards. */
export const CheckField=forwardRef<HTMLInputElement,CheckFieldProps>(function CheckField({label,hint,toggle=false,id,className,...props},ref){
  const generated=useId(),key=id||generated;
  return <div className={cx('sp-check',className)} data-toggle={toggle||undefined}>
    <label><input {...props} type="checkbox" role={toggle?'switch':undefined} ref={ref} id={key}
      aria-describedby={described(key,props['aria-describedby'],hint)}/><span>{label}</span></label>
    {hint&&<p id={key+'-help'} className="sp-help">{hint}</p>}
  </div>;
});

export interface ChoiceOption<T extends string=string> {value:T;label:string;hint?:string}
export interface ChoiceFieldProps<T extends string=string> {label:string;options:readonly ChoiceOption<T>[];value:T;onChange:(value:T)=>void;disabled?:boolean;id?:string;compact?:boolean}
/** One of a few choices, each with its consequence in words. `compact` puts two to four single words side by side. Use SelectField for a long or self-explanatory list. */
export function ChoiceField<T extends string>({label,options,value,onChange,disabled,id,compact}:ChoiceFieldProps<T>){
  const generated=useId(),key=id||generated;
  return <fieldset className="sp-choice" data-compact={compact||undefined} id={key} disabled={disabled}><legend className="sp-label">{label}</legend>
    {options.map(option=><div className="sp-check" key={option.value}>
      <label><input type="radio" name={key} value={option.value} checked={option.value===value} onChange={()=>onChange(option.value)}
        aria-describedby={option.hint?`${key}-${option.value}`:undefined}/><span>{option.label}</span></label>
      {option.hint&&<p id={`${key}-${option.value}`} className="sp-help">{option.hint}</p>}
    </div>)}
  </fieldset>;
}
