import {defineComponent,h,ref,useId,type PropType,type VNode} from 'vue';

const field={label:{type:String,required:true as const},hint:String,error:String,id:String};
const describe=(key:string,own:unknown,note:string|undefined)=>[own,note?key+'-help':undefined].filter(Boolean).join(' ')||undefined;
const wrap=(key:string,p:{label:string;hint?:string;error?:string},control:VNode)=>h('div',{class:'sp-field'},[
  h('label',{class:'sp-label',for:key},p.label),control,
  (p.error||p.hint)&&h('p',{id:key+'-help',class:['sp-help',p.error&&'sp-error'],role:p.error?'alert':undefined},p.error||p.hint)
]);

/** One vertical rhythm for labels, controls and actions. */
export const Form=defineComponent({name:'SpForm',setup:(_,{slots})=>()=>h('form',{class:'sp-form'},slots.default?.())});

export const SelectField=defineComponent({name:'SpSelectField',inheritAttrs:false,props:{...field,modelValue:{type:String,default:''}},
  emits:{'update:modelValue':(value:string)=>typeof value==='string'},
  setup(p,{attrs,emit,slots}){const generated=useId();return()=>{const key=p.id||generated;
    return wrap(key,p,h('select',{...attrs,id:key,class:['sp-select',attrs.class],value:p.modelValue,'aria-invalid':!!p.error||undefined,
      'aria-describedby':describe(key,attrs['aria-describedby'],p.error||p.hint),
      onChange:(event:Event)=>emit('update:modelValue',(event.target as HTMLSelectElement).value)},slots.default?.()));};}});

export const TextAreaField=defineComponent({name:'SpTextAreaField',inheritAttrs:false,props:{...field,modelValue:{type:String,default:''},rows:{type:Number,default:3}},
  emits:{'update:modelValue':(value:string)=>typeof value==='string'},
  setup(p,{attrs,emit}){const generated=useId();return()=>{const key=p.id||generated;
    return wrap(key,p,h('textarea',{...attrs,id:key,rows:p.rows,class:['sp-textarea',attrs.class],value:p.modelValue,'aria-invalid':!!p.error||undefined,
      'aria-describedby':describe(key,attrs['aria-describedby'],p.error||p.hint),
      onInput:(event:Event)=>emit('update:modelValue',(event.target as HTMLTextAreaElement).value)}));};}});

/** The native input covers the visible parts, so the browser owns the file dialog, drops and focus while the words stay ours. */
export const FileField=defineComponent({name:'SpFileField',inheritAttrs:false,
  props:{...field,buttonLabel:{type:String,default:'Vel fil'},emptyLabel:{type:String,default:'Ingen fil vald'}},
  emits:{select:(files:FileList|null)=>files===null||typeof files==='object'},
  setup(p,{attrs,emit}){const generated=useId(),chosen=ref('');return()=>{const key=p.id||generated;
    return wrap(key,p,h('div',{class:'sp-file-box'},[h('span',{class:'sp-file-button','aria-hidden':'true'},p.buttonLabel),
      h('span',{class:'sp-file-name','aria-hidden':'true'},chosen.value||p.emptyLabel),
      h('input',{...attrs,type:'file',id:key,class:['sp-file',attrs.class],'aria-invalid':!!p.error||undefined,
        'aria-describedby':describe(key,attrs['aria-describedby'],p.error||p.hint),
        onChange:(event:Event)=>{const files=(event.target as HTMLInputElement).files;chosen.value=Array.from(files??[],file=>file.name).join(', ');emit('select',files);}})]));};}});

/** `toggle` is for a choice that takes effect at once; use a checkbox when a form is saved afterwards. */
export const CheckField=defineComponent({name:'SpCheckField',inheritAttrs:false,
  props:{label:{type:String,required:true},hint:String,id:String,toggle:Boolean,modelValue:Boolean},
  emits:{'update:modelValue':(value:boolean)=>typeof value==='boolean'},
  setup(p,{attrs,emit}){const generated=useId();return()=>{const key=p.id||generated;
    return h('div',{class:['sp-check',attrs.class],'data-toggle':p.toggle||undefined},[
      h('label',[h('input',{...attrs,class:undefined,type:'checkbox',role:p.toggle?'switch':undefined,id:key,checked:p.modelValue,
        'aria-describedby':describe(key,attrs['aria-describedby'],p.hint),
        onChange:(event:Event)=>emit('update:modelValue',(event.target as HTMLInputElement).checked)}),h('span',p.label)]),
      p.hint&&h('p',{id:key+'-help',class:'sp-help'},p.hint)]);};}});

/** One of a few choices, each with its consequence in words. Use SelectField for a long or self-explanatory list. */
export const ChoiceField=defineComponent({name:'SpChoiceField',
  props:{label:{type:String,required:true},options:{type:Array as PropType<readonly {value:string;label:string;hint?:string}[]>,required:true},modelValue:{type:String,default:''},disabled:Boolean,id:String,compact:Boolean},
  emits:{'update:modelValue':(value:string)=>typeof value==='string'},
  setup(p,{emit}){const generated=useId();return()=>{const key=p.id||generated;
    return h('fieldset',{class:'sp-choice','data-compact':p.compact||undefined,id:key,disabled:p.disabled||undefined},[h('legend',{class:'sp-label'},p.label),
      ...p.options.map(option=>h('div',{class:'sp-check',key:option.value},[
        h('label',[h('input',{type:'radio',name:key,value:option.value,checked:option.value===p.modelValue,
          'aria-describedby':option.hint?`${key}-${option.value}`:undefined,onChange:()=>emit('update:modelValue',option.value)}),h('span',option.label)]),
        option.hint&&h('p',{id:`${key}-${option.value}`,class:'sp-help'},option.hint)]))]);};}});
