import {readFileSync} from 'node:fs';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {cleanup as cleanupReact,fireEvent,render} from '@testing-library/react';
import {cleanup as cleanupVue,render as renderVue} from '@testing-library/vue';
import {h} from 'vue';
import {CheckField,ChoiceField,FileField,Form,MenuItem,PageHeader,PersonList,Row,Section,SelectField,TextAreaField,Theme} from '../src/react/index';
import * as Vue from '../src/vue/index';
afterEach(()=>{cleanupReact();cleanupVue();});

const css=readFileSync('src/styles.css','utf8');
const luminance=(hex:string)=>{const full=hex.length===4?'#'+[...hex.slice(1)].map(c=>c+c).join(''):hex;
  const [r,g,b]=[1,3,5].map(i=>parseInt(full.slice(i,i+2),16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);return .2126*r+.7152*g+.0722*b;};
const contrast=(a:string,b:string)=>{const [x,y]=[luminance(a),luminance(b)].sort((m,n)=>n-m);return (x+.05)/(y+.05);};

describe('foundation tokens',()=>{
 it('separates control edges and links from quiet dividers in both editions and modes',()=>{
  const block=css.slice(css.indexOf('.sp-theme[data-design=kretsrom], .kr-shell {'));
  const pair=(name:string)=>block.match(new RegExp(`--sp-${name}: light-dark\\((#[0-9a-f]+),(#[0-9a-f]+)\\)`))!.slice(1);
  const editorial=(start:string,name:string)=>css.slice(css.indexOf(start)).match(new RegExp(`--sp-${name}:(#[0-9a-f]+)`))![1];
  const themes=[0,1].map(i=>({canvas:pair('canvas')[i],edge:pair('edge')[i],link:pair('link')[i],primary:pair('primary')[i],onPrimary:pair('on-primary')[i]}))
   .concat([{canvas:editorial('.sp-theme{','canvas'),edge:editorial('.sp-theme{','edge'),link:editorial('.sp-theme{','link'),primary:'#d9ed70',onPrimary:'#191b18'},
     {canvas:editorial('.sp-theme[data-theme=dark]{','canvas'),edge:editorial('.sp-theme[data-theme=dark]{','edge'),link:editorial('.sp-theme[data-theme=dark]{','link'),primary:'#d9ed70',onPrimary:'#191b18'}]);
  for(const theme of themes){
   expect(contrast(theme.edge,theme.canvas)).toBeGreaterThanOrEqual(3);
   expect(contrast(theme.link,theme.canvas)).toBeGreaterThanOrEqual(4.5);
   expect(contrast(theme.onPrimary,theme.primary)).toBeGreaterThanOrEqual(4.5);
  }
 });
 it('marks the edition on the theme so dialogs outside the shell inherit it',()=>{
  const r=render(<Theme design="kretsrom">x</Theme>);expect(r.container.firstElementChild!.getAttribute('data-design')).toBe('kretsrom');
  const v=renderVue(Vue.Theme,{props:{design:'kretsrom'}});expect(v.container.firstElementChild!.getAttribute('data-design')).toBe('kretsrom');
 });
});

describe('React form and structure parts',()=>{
 it('connects labels, help and errors to every control',()=>{
  const choose=vi.fn(),write=vi.fn(),toggle=vi.fn();
  const r=render(<Form aria-label="Channel"><SelectField label="Kind" hint="Who can join" defaultValue="a" onChange={choose}><option value="a">A</option><option value="b">B</option></SelectField>
   <TextAreaField label="About" error="Too long" onChange={write}/><FileField label="Photo" accept="image/png"/>
   <CheckField label="Mentions" hint="Only when named" onChange={toggle}/><CheckField toggle label="Events"/></Form>);
  const kind=r.getByLabelText('Kind');fireEvent.change(kind,{target:{value:'b'}});expect(choose).toHaveBeenCalledTimes(1);
  expect(document.getElementById(kind.getAttribute('aria-describedby')!)?.textContent).toBe('Who can join');
  const about=r.getByLabelText('About');expect(about.getAttribute('aria-invalid')).toBe('true');expect(r.getByRole('alert').textContent).toBe('Too long');
  const photo=r.getByLabelText('Photo');expect(photo.getAttribute('type')).toBe('file');expect(r.getByText('Ingen fil vald')).toBeTruthy();
  fireEvent.change(photo,{target:{files:[new File(['x'],'me.png',{type:'image/png'})]}});expect(r.getByText('me.png')).toBeTruthy();
  const mentions=r.getByRole('checkbox',{name:'Mentions'});fireEvent.click(mentions);expect(toggle).toHaveBeenCalledTimes(1);
  expect(r.getByRole('switch',{name:'Events'})).toBeTruthy();
 });
 it('keeps row and menu names short while the detail describes them',()=>{
  const open=vi.fn();const r=render(<><Row label="Profile" detail="Name and status" onClick={open}/><MenuItem tone="danger" onClick={open}>Leave</MenuItem><MenuItem detail="Off">Alerts</MenuItem></>);
  const row=r.getByRole('button',{name:'Profile'});expect(row.getAttribute('type')).toBe('button');fireEvent.click(row);
  expect(document.getElementById(row.getAttribute('aria-describedby')!)?.textContent).toBe('Name and status');
  fireEvent.click(r.getByRole('button',{name:'Leave'}));expect(open).toHaveBeenCalledTimes(2);
  expect(r.container.querySelector('.sp-menu-item > .sp-menu-icon')).toBeTruthy();
  expect(r.container.querySelectorAll('.sp-menu-detail')).toHaveLength(1);expect(r.getByText('Off').className).toBe('sp-menu-detail');
 });
 it('explains each choice and keeps one command beside the section title',()=>{
  const choose=vi.fn(),edit=vi.fn();const options=[{value:'all',label:'Everyone',hint:'Anyone can join'},{value:'some',label:'Invited'}];
  const check=(r:{getByRole:ReturnType<typeof render>['getByRole']})=>{
   const all=r.getByRole('radio',{name:'Everyone'});expect(document.getElementById(all.getAttribute('aria-describedby')!)?.textContent).toBe('Anyone can join');
   expect((r.getByRole('radio',{name:'Invited'}) as HTMLInputElement).checked).toBe(true);expect(r.getByRole('group',{name:'Who can join?'})).toBeTruthy();
   fireEvent.click(all);expect(choose).toHaveBeenLastCalledWith('all');
   fireEvent.click(r.getByRole('button',{name:'Edit'}));expect(edit).toHaveBeenCalled();expect(r.getByRole('region',{name:'About'}).querySelector('.sp-section-head > .sp-section-title')).toBeTruthy();
   expect(r.getByRole('button',{name:'Delete'}).getAttribute('data-tone')).toBe('danger');
  };
  check(render(<><ChoiceField label="Who can join?" options={options} value="some" onChange={choose}/><Section title="About" action={<button onClick={edit}>Edit</button>}/><Row label="Delete" tone="danger"/></>));cleanupReact();choose.mockClear();edit.mockClear();
  check(renderVue({render:()=>[h(Vue.ChoiceField,{label:'Who can join?',options,modelValue:'some','onUpdate:modelValue':choose}),h(Vue.Section,{title:'About'},{action:()=>h('button',{onClick:edit},'Edit')}),h(Vue.Row,{label:'Delete',tone:'danger'})]}));
 });
 it('names back and heading separately and groups person actions',()=>{
  const back=vi.fn();const r=render(<><PageHeader title="Settings" backLabel="Close settings" onBack={back}/><Section title="Account">Body</Section>
   <PersonList people={[{id:'1',name:'Anne'}]} actions={()=><><button>One</button><button>Two</button></>}/></>);
  fireEvent.click(r.getByRole('button',{name:'Close settings'}));expect(back).toHaveBeenCalledTimes(1);
  expect(r.getByRole('heading',{level:1,name:'Settings'})).toBeTruthy();expect(r.getByRole('region',{name:'Account'})).toBeTruthy();
  expect(r.container.querySelectorAll('.sp-person > .sp-person-actions > button')).toHaveLength(2);
 });
});

describe('Vue form and structure parts',()=>{
 it('emits typed values with the same labels and roles',async()=>{
  const r=renderVue(Vue.SelectField,{props:{label:'Kind',modelValue:'a',hint:'Who can join'},slots:{default:()=>[h('option',{value:'a'},'A'),h('option',{value:'b'},'B')]}});
  await fireEvent.change(r.getByLabelText('Kind'),{target:{value:'b'}});expect(r.emitted()['update:modelValue'][0]).toEqual(['b']);
  const area=renderVue(Vue.TextAreaField,{props:{label:'About',error:'Too long'}});expect(area.getByRole('alert').textContent).toBe('Too long');
  const check=renderVue(Vue.CheckField,{props:{label:'Events',toggle:true}});await fireEvent.click(check.getByRole('switch',{name:'Events'}));
  expect(check.emitted()['update:modelValue'][0]).toEqual([true]);
 });
 it('renders row, menu item and page header with the shared anatomy',async()=>{
  const row=renderVue(Vue.Row,{props:{label:'Profile',detail:'Name'}});expect(row.getByRole('button',{name:'Profile'}).getAttribute('aria-describedby')).toBeTruthy();
  const item=renderVue(Vue.MenuItem,{props:{tone:'danger'},slots:{default:'Leave'}});expect(item.getByRole('button',{name:'Leave'}).getAttribute('data-tone')).toBe('danger');
  expect(item.container.querySelector('.sp-menu-detail')).toBeNull();
  const state=renderVue(Vue.MenuItem,{slots:{default:'Alerts',detail:'Off'}});expect(state.getByText('Off').className).toBe('sp-menu-detail');
  const page=renderVue(Vue.PageHeader,{props:{title:'Settings',back:true}});await fireEvent.click(page.getByRole('button',{name:'Tilbake'}));expect(page.emitted().back).toHaveLength(1);
 });
});
