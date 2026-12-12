import {afterEach,describe,it,expect,vi} from 'vitest';
import {render,fireEvent,cleanup as cleanupReact} from '@testing-library/react';
import {render as renderVue,cleanup as cleanupVue} from '@testing-library/vue';
import {KretsromShell,KretsromMessage,KretsromComposerRow,Theme,Composer,TextField,EventCard,Button,Message} from '../src/react/index';
import {h} from 'vue';
import * as Vue from '../src/vue/index';
afterEach(()=>{cleanupReact();cleanupVue();});
describe('React controls',()=>{
 it('symbol controls retain accessible toggle state and pending semantics',()=>{
  const action=vi.fn();const r=render(<Button variant="symbol" aria-label="Notifications" aria-pressed onClick={action}>♧</Button>);
  const button=r.getByRole('button',{name:'Notifications'});
  expect(button.getAttribute('data-variant')).toBe('symbol');expect(button.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(button);expect(action).toHaveBeenCalledTimes(1);
  r.rerender(<Button variant="symbol" busy aria-label="Notifications" aria-pressed>♧</Button>);
  expect(button.getAttribute('aria-busy')).toBe('true');expect((button as HTMLButtonElement).disabled).toBe(true);
 });
 it('keeps string authors compatible and rich author actions independent',()=>{
  const badge=vi.fn(),status=vi.fn();
  const r=render(<Message author="Anne" time="12:00">Hello</Message>);
  expect(r.container.querySelector('.sp-message-meta strong')?.textContent).toBe('Anne');
  r.rerender(<Message author="Anne" time="12:00" authorContent={<><strong>Anne</strong><button onClick={badge}>Badge</button><button onClick={status}>Edit status</button></>}>Hello</Message>);
  fireEvent.click(r.getByRole('button',{name:'Edit status'}));
  expect(status).toHaveBeenCalledTimes(1);expect(badge).not.toHaveBeenCalled();
  fireEvent.click(r.getByRole('button',{name:'Badge'}));expect(badge).toHaveBeenCalledTimes(1);
 });
 it('keeps optional reactions below the body and independent from primary actions',()=>{
  const react=vi.fn(),action=vi.fn();
  const r=render(<Message author="Anne" time="12:00" actions={<button onClick={action}>Reply</button>} reactions={<button onClick={react}>Like 2</button>}>Hello</Message>);
  const article=r.container.querySelector('.sp-message')!;
  expect(Array.from(article.children).map(node=>node.className)).toEqual(['sp-message-meta','sp-message-body','sp-message-actions','sp-message-reactions']);
  expect(article.querySelector('.sp-message-actions')?.tagName).toBe('DIV');
  expect(article.querySelector('.sp-message-reactions')?.tagName).toBe('FOOTER');
  fireEvent.click(r.getByRole('button',{name:'Like 2'}));expect(react).toHaveBeenCalledTimes(1);expect(action).not.toHaveBeenCalled();
  r.rerender(<Message author="Anne" time="12:00">Hello</Message>);
  expect(r.container.querySelector('.sp-message-actions')).toBeNull();expect(r.container.querySelector('.sp-message-reactions')).toBeNull();
 });
 it('keeps a draft controlled, trims submitted text and ignores IME Enter',()=>{const send=vi.fn();const change=vi.fn();const r=render(<Composer label="Message" value="  Hello  " onChange={change} onSend={send}/>);const input=r.getByLabelText('Message');fireEvent.keyDown(input,{key:'Enter',ctrlKey:true,isComposing:true});expect(send).not.toHaveBeenCalled();fireEvent.keyDown(input,{key:'Enter',ctrlKey:true});expect(send).toHaveBeenCalledExactlyOnceWith('Hello');expect((input as HTMLTextAreaElement).value).toBe('  Hello  ');});
 it('does not submit an empty or busy composer',()=>{const send=vi.fn();const r=render(<Composer label="Message" value=" " onChange={()=>{}} onSend={send}/>);fireEvent.submit(r.container.querySelector('form')!);expect(send).not.toHaveBeenCalled();r.rerender(<Composer label="Message" value="Hello" busy onChange={()=>{}} onSend={send}/>);fireEvent.submit(r.container.querySelector('form')!);expect(send).not.toHaveBeenCalled();});
 it('uses unique field IDs and connects validation text',()=>{const r=render(<><TextField label="First" error="Required"/><TextField label="Second"/></>);const first=r.getByLabelText('First');expect(first.id).not.toBe(r.getByLabelText('Second').id);expect(document.getElementById(first.getAttribute('aria-describedby')!)?.textContent).toBe('Required');});
 it('emits a single controlled RSVP selection',()=>{const change=vi.fn();const r=render(<EventCard title="Dinner" when="18:00" value="yes" onChange={change}/>);expect((r.getByRole('radio',{name:'Eg kjem'}) as HTMLInputElement).checked).toBe(true);fireEvent.click(r.getByRole('radio',{name:'Kanskje'}));expect(change).toHaveBeenCalledWith('maybe');});
 it('preserves content and defaults buttons to non-submit',()=>{const r=render(<Theme mode="dark"><Button>Save</Button></Theme>);expect(r.getByRole('button').getAttribute('type')).toBe('button');expect(r.container.querySelector('[data-theme=dark]')).toBeTruthy();});
});
describe('Vue controls',()=>{
 it('symbol controls preserve native accessible toggle and busy attributes',()=>{
  const r=renderVue(Vue.Button,{props:{variant:'symbol',busy:true},attrs:{'aria-label':'Notifications','aria-pressed':'true'}});
  const button=r.getByRole('button',{name:'Notifications'});
  expect(button.getAttribute('data-variant')).toBe('symbol');expect(button.getAttribute('aria-pressed')).toBe('true');
  expect(button.getAttribute('aria-busy')).toBe('true');expect((button as HTMLButtonElement).disabled).toBe(true);
 });
 it('supports the same author slot while retaining plain author rendering',async()=>{
  const plain=renderVue(Vue.Message,{props:{author:'Anne',time:'12:00'},slots:{default:'Hello'}});
  expect(plain.container.querySelector('.sp-message-meta strong')?.textContent).toBe('Anne');plain.unmount();
  const badge=vi.fn(),status=vi.fn();
  const r=renderVue(Vue.Message,{props:{author:'Anne',time:'12:00'},slots:{default:'Hello',author:()=>[h('strong','Anne'),h('button',{onClick:badge},'Badge'),h('button',{onClick:status},'Edit status')]}});
  await fireEvent.click(r.getByRole('button',{name:'Edit status'}));expect(status).toHaveBeenCalledTimes(1);expect(badge).not.toHaveBeenCalled();
  await fireEvent.click(r.getByRole('button',{name:'Badge'}));expect(badge).toHaveBeenCalledTimes(1);
 });
 it('keeps optional reaction slots separate from message actions',async()=>{
  const react=vi.fn(),action=vi.fn();
  const r=renderVue(Vue.Message,{props:{author:'Anne',time:'12:00'},slots:{default:'Hello',actions:()=>h('button',{onClick:action},'Reply'),reactions:()=>h('button',{onClick:react},'Like 2')}});
  const article=r.container.querySelector('.sp-message')!;
  expect(Array.from(article.children).map(node=>node.className)).toEqual(['sp-message-meta','sp-message-body','sp-message-actions','sp-message-reactions']);
  expect(article.querySelector('.sp-message-actions')?.tagName).toBe('DIV');
  expect(article.querySelector('.sp-message-reactions')?.tagName).toBe('FOOTER');
  await fireEvent.click(r.getByRole('button',{name:'Like 2'}));expect(react).toHaveBeenCalledTimes(1);expect(action).not.toHaveBeenCalled();
  r.unmount();
  const plain=renderVue(Vue.Message,{props:{author:'Anne',time:'12:00'},slots:{default:'Hello'}});
  expect(plain.container.querySelector('.sp-message-actions')).toBeNull();expect(plain.container.querySelector('.sp-message-reactions')).toBeNull();
 });
 it('renders Theme content and emits a trimmed composer send',async()=>{const r=renderVue(Vue.Composer,{props:{label:'Message',modelValue:'  Hello  '}});await fireEvent.submit(r.container.querySelector('form')!);expect(r.emitted().send).toEqual([['Hello']]);expect((r.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('  Hello  ');const theme=renderVue(Vue.Theme,{props:{mode:'dark'},slots:{default:'Theme content'}});expect(theme.getByText('Theme content')).toBeTruthy();});
 it('forwards field attributes and emits model updates',async()=>{const r=renderVue(Vue.TextField,{props:{label:'Name',modelValue:'',error:'Required'},attrs:{autocomplete:'name'}});const input=r.getByLabelText('Name');expect(input.getAttribute('autocomplete')).toBe('name');await fireEvent.input(input,{target:{value:'Anne'}});expect(r.emitted()['update:modelValue']).toEqual([['Anne']]);expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe('Required');});
 it('blocks busy sends and emits RSVP changes',async()=>{const r=renderVue(Vue.Composer,{props:{label:'Message',modelValue:'Hello',busy:true}});await fireEvent.submit(r.container.querySelector('form')!);expect(r.emitted().send).toBeUndefined();const e=renderVue(Vue.EventCard,{props:{title:'Dinner',when:'18:00',modelValue:'yes'}});await fireEvent.click(e.getByRole('radio',{name:'Kanskje'}));expect(e.emitted()['update:modelValue']).toEqual([['maybe']]);});
});

describe('Kretsrom layout', () => {
  it('owns the room, directory and reading order in React', () => {
    const view = render(<KretsromShell view="detail" masthead="Sprøyt" directory="Kretsar" roomHeader="#Prat">
      <KretsromMessage author="Lotte" avatar="L" time="18.32" actions="Reager">Skål!</KretsromMessage>
      <KretsromComposerRow tools="Verktøy" send="Send">Kladd</KretsromComposerRow>
    </KretsromShell>);
    expect(view.getByRole('navigation').textContent).toBe('Kretsar');
    expect(view.getByRole('article').textContent).toBe('LLotte18.32Skål!Reager');
    expect(view.container.querySelector('.kr-compose')?.textContent).toBe('VerktøyKladdSend');
  });
  it('keeps the same room slots in Vue', () => {
    const view = renderVue(Vue.KretsromShell, { props: { view: 'list' }, slots: {
      masthead: () => 'Sprøyt', directory: () => 'Kretsar', roomHeader: () => '#Prat',
      default: () => h(Vue.KretsromMessage, { author: 'Lotte', time: '18.32' }, {
        avatar: () => 'L', default: () => 'Skål!', actions: () => 'Reager'
      })
    }});
    expect(view.getByRole('navigation').textContent).toBe('Kretsar');
    expect(view.getByRole('article').textContent).toBe('LLotte18.32Skål!Reager');
  });
});

describe('independent continuation controls', () => {
 for (const Component of [Message, KretsromMessage]) it('keeps React time and actions mounted across regrouping', async () => {
  const action=vi.fn();const controls=<button onClick={action}>Message menu</button>;
  const view=render(<Component author="Anne" avatar="A" time="12:00" status="Retry needed" headerActions={controls} actions={<button>Reply</button>}>Body</Component>);
  const time=view.container.querySelector('time');const menu=view.getByRole('button',{name:'Message menu'});
  view.rerender(<Component author="Anne" avatar="A" time="12:00" status="Retry needed" continuation headerActions={controls} actions={<button>Reply</button>}>Body</Component>);
  expect(view.queryByText('Anne')).toBeNull();expect(view.getByRole('article',{name:'Anne'})).toBeTruthy();
  expect(view.container.querySelector('time')).toBe(time);expect(view.getByRole('button',{name:'Message menu'})).toBe(menu);
  expect(view.getByText('Retry needed')).toBeTruthy();expect(view.getByRole('button',{name:'Reply'})).toBeTruthy();
  await fireEvent.click(menu);expect(action).toHaveBeenCalledTimes(1);
  view.rerender(<Component author="Anne" avatar="A" time="12:00" headerActions={controls}>Body</Component>);
  expect(view.getByText('Anne')).toBeTruthy();expect(view.container.querySelector('time')).toBe(time);
 });
 for (const Component of [Vue.Message, Vue.KretsromMessage]) it('keeps Vue metadata/actions through both continuation transitions', async () => {
  const action=vi.fn();const view=renderVue(Component,{props:{author:'Anne',time:'12:00',status:'Edited'},slots:{
   default:()=> 'Body',headerActions:()=>h('button',{onClick:action},'Message menu'),actions:()=>h('button','Reply')
  }});
  const time=view.container.querySelector('time');const menu=view.getByRole('button',{name:'Message menu'});
  await view.rerender({continuation:true});expect(view.queryByText('Anne')).toBeNull();
  expect(view.getByRole('article',{name:'Anne'})).toBeTruthy();expect(view.container.querySelector('time')).toBe(time);
  expect(view.getByText('Edited')).toBeTruthy();expect(view.getByRole('button',{name:'Reply'})).toBeTruthy();
  await fireEvent.click(menu);expect(action).toHaveBeenCalledTimes(1);
  await view.rerender({continuation:false});expect(view.getByText('Anne')).toBeTruthy();expect(view.container.querySelector('time')).toBe(time);
 });
});
