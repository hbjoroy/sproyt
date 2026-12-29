import {defineComponent,h,useId,type PropType} from 'vue';

const icon=(path:string,extra='')=>h('svg',{class:['sp-icon',extra],viewBox:'0 0 20 20','aria-hidden':'true'},[h('path',{d:path})]);

export const PageHeader=defineComponent({name:'SpPageHeader',props:{title:{type:String,required:true},titleId:String,back:Boolean,backLabel:{type:String,default:'Tilbake'}},
  emits:['back'],setup:(p,{slots,emit})=>()=>h('header',{class:'sp-page-header'},[
    p.back&&h('button',{type:'button',class:'sp-button sp-page-back','data-variant':'symbol','aria-label':p.backLabel,title:p.backLabel,onClick:()=>emit('back')},[icon('m12 4-6 6 6 6')]),
    h('h1',{id:p.titleId,tabindex:-1},p.title),
    slots.actions&&h('div',{class:'sp-page-actions'},slots.actions())])});

export const Section=defineComponent({name:'SpSection',props:{title:{type:String,required:true},description:String,level:{type:Number as PropType<2|3|4>,default:3}},
  setup:(p,{slots})=>()=>h('section',{'aria-label':p.title,class:'sp-section'},[
    slots.action?h('div',{class:'sp-section-head'},[h(`h${p.level}`,{class:'sp-section-title'},p.title),slots.action()]):h(`h${p.level}`,{class:'sp-section-title'},p.title),p.description&&h('p',{class:'sp-help'},p.description),slots.default?.()])});

/** A full-width destination or action. The detail describes the name; it is not part of it. */
export const Row=defineComponent({name:'SpRow',props:{label:{type:String,required:true},detail:String,tone:{type:String as PropType<'default'|'danger'>,default:'default'}},setup(p,{slots}){const id=useId();return()=>
  h('button',{type:'button',class:'sp-item','data-tone':p.tone==='danger'?p.tone:undefined,'aria-label':p.label,'aria-describedby':p.detail?id:undefined},[
    slots.leading&&h('span',{class:'sp-item-leading','aria-hidden':'true'},slots.leading()),
    h('span',{class:'sp-item-copy'},[h('span',{class:'sp-item-label'},p.label),p.detail&&h('span',{class:'sp-item-detail',id},p.detail)]),
    slots.trailing&&h('span',{class:'sp-item-trailing'},slots.trailing()),icon('m8 4 6 6-6 6','sp-item-arrow')]);}});

/** Every item keeps the same icon gutter and text edge, also without an icon. */
export const MenuItem=defineComponent({name:'SpMenuItem',props:{tone:{type:String as PropType<'default'|'danger'>,default:'default'}},
  setup:(p,{slots})=>()=>h('button',{type:'button',class:'sp-menu-item','data-tone':p.tone},[
    h('span',{class:'sp-menu-icon','aria-hidden':'true'},slots.icon?.()),h('span',slots.default?.()),
    slots.detail&&h('span',{class:'sp-menu-detail'},slots.detail())])});
