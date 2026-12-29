import {afterEach,beforeEach,describe,it,expect,vi} from 'vitest';
import {bindReactionGesture,openReactionPicker,type EmojiItem,type ReactionPickerOptions} from '../src/reactions';
beforeEach(()=>{
 // jsdom has no dialog layer. The picker needs only the open state here; the app's browser tests cover placement.
 HTMLDialogElement.prototype.show=HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
 HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};
 vi.stubGlobal('matchMedia',()=>({matches:false}));
});
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();document.body.replaceChildren();});

const items=(text:string)=>text.split(' ').map((emoji):EmojiItem=>[emoji,`name ${emoji}`]);
function open(options:Partial<ReactionPickerOptions>={}){
 document.body.innerHTML='<div class="sp-theme"><article><p>Hello</p><button>React</button></article></div>';
 const anchor=document.querySelector('button')!;anchor.focus();
 const onSelect=vi.fn(),onClose=vi.fn();
 const close=openReactionPicker(anchor,{onSelect,onClose,title:'React',steady:items('👍 ❤️'),own:items('🎉'),groups:[{label:'Mine',icon:'🕘',items:items('👍 🎉')},{label:'Food',icon:'🍔',items:items('🍔 🍕 🌮 🥐 🍎 🍌 🍇 🍒 🥝 🍍')}],...options});
 const dialog=()=>document.querySelector<HTMLDialogElement>('.sp-reaction-picker');
 const button=(name:string)=>dialog()!.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
 const press=(key:string,init:KeyboardEventInit={})=>document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...init}));
 return {anchor,onSelect,onClose,close,dialog,button,press};
}
describe('picker row',()=>{
 it('keeps steady choices first, then a divider, the own ones and the way to the rest',()=>{
  const {dialog,button}=open({selected:emoji=>emoji==='❤️'});
  expect(Array.from(dialog()!.querySelector('.sp-emoji-row')!.children).map(node=>node.textContent)).toEqual(['👍','❤️','','🎉','+']);
  expect(button('name ❤️').getAttribute('aria-pressed')).toBe('true');expect(button('name 👍').getAttribute('aria-pressed')).toBe('false');
  expect(document.activeElement).toBe(button('name 👍'));
 });
 it('chooses once, returns focus and reports closing before the choice',()=>{
  const {anchor,onSelect,onClose,dialog,button,close}=open();button('name 🎉').click();
  expect(onSelect.mock.calls).toEqual([['🎉']]);expect(onClose).toHaveBeenCalledTimes(1);expect(dialog()).toBeNull();expect(document.activeElement).toBe(anchor);
  close();expect(onClose).toHaveBeenCalledTimes(1);
 });
 it('wraps with arrows and Tab, and leaves with Escape or a press outside',()=>{
  const {dialog,button,press,anchor}=open();
  press('ArrowLeft');expect(document.activeElement).toBe(button('Fleire emoji'));press('Tab');expect(document.activeElement).toBe(button('name 👍'));
  press('Tab',{shiftKey:true});expect(document.activeElement).toBe(button('Fleire emoji'));press('Escape');expect(dialog()).toBeNull();expect(document.activeElement).toBe(anchor);
  const kept=open({keep:document.createElement('div')});kept.anchor.dispatchEvent(new Event('pointerdown',{bubbles:true}));expect(kept.dialog()).not.toBeNull();
  document.querySelector('p')!.dispatchEvent(new Event('pointerdown',{bubbles:true}));expect(kept.dialog()).toBeNull();
 });
 it('works with only a plain list, as in the examples',()=>{
  const {dialog}=open({steady:undefined,own:undefined,groups:undefined,items:items('🍔 🍕 🌮 🥐 🍎 🍌 🍇')});
  expect(dialog()!.querySelectorAll('.sp-emoji')).toHaveLength(6);
 });
});
describe('picker sheet',()=>{
 it('shows a drawn emoji as a small image and returns its name',()=>{
  const logo:EmojiItem=[':logo:','Logo','data:image/svg+xml,x'];
  const {dialog,button,onSelect}=open({own:[logo],selected:emoji=>emoji===':logo:'});
  const image=button('Logo').querySelector('img')!;
  expect([image.width,image.height,image.alt,image.getAttribute('src')]).toEqual([24,24,'','data:image/svg+xml,x']);
  expect(button('Logo').textContent).toBe('');expect(button('Logo').getAttribute('aria-pressed')).toBe('true');
  button('Logo').click();expect(onSelect).toHaveBeenCalledWith(':logo:');expect(dialog()).toBeNull();
 });
 it('offers a group action, also when the group is empty, and closes before it runs',()=>{
  const seen:unknown[]=[];const run=()=>seen.push(document.querySelector('.sp-reaction-picker'));
  const {dialog,onSelect,onClose}=open({view:'sheet',groups:[{label:'Ours',icon:'⭐',items:[],action:{label:'Make one',run}},{label:'Food',icon:'🍔',items:items('🍔')}]});
  expect(Array.from(dialog()!.querySelectorAll('.sp-emoji-tab')).map(tab=>tab.getAttribute('aria-label'))).toEqual(['Ours','Food']);
  Array.from(dialog()!.querySelectorAll('button')).find(item=>item.textContent==='Make one')!.click();
  expect(seen).toEqual([null]);expect(onClose).toHaveBeenCalledTimes(1);expect(onSelect).not.toHaveBeenCalled();
 });
 it('opens from the row with one tab per group and searches every group once',()=>{
  const {dialog,button,onSelect}=open();button('Fleire emoji').click();
  expect(document.querySelectorAll('.sp-reaction-picker')).toHaveLength(1);expect(dialog()!.dataset.view).toBe('sheet');
  expect(Array.from(dialog()!.querySelectorAll('.sp-emoji-tab')).map(tab=>tab.getAttribute('aria-label'))).toEqual(['Mine','Food']);
  const search=dialog()!.querySelector('input')!;expect(document.activeElement).toBe(search);
  search.value='NAME 🎉';search.dispatchEvent(new Event('input'));
  const found=()=>Array.from(dialog()!.querySelectorAll('.sp-emoji-list:not([hidden]) .sp-emoji')).map(node=>node.textContent);
  expect(found()).toEqual(['🎉']);search.value='nothing';search.dispatchEvent(new Event('input'));expect(found()).toEqual([]);expect(dialog()!.textContent).toContain('Ingen treff');
  search.value='🎉';search.dispatchEvent(new Event('input'));search.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));expect(onSelect).toHaveBeenCalledWith('🎉');
 });
 it('moves by row and column across groups with one tab stop',()=>{
  const {button,press,dialog}=open({view:'sheet'});press('ArrowDown');expect(document.activeElement).toBe(button('name 👍'));
  press('ArrowRight');press('ArrowDown');expect(document.activeElement!.textContent).toBe('🍕');press('ArrowDown');expect(document.activeElement!.textContent).toBe('🍍');
  press('ArrowLeft');press('ArrowLeft');expect(document.activeElement!.textContent).toBe('🍒');expect(dialog()!.querySelectorAll('.sp-emoji[tabindex="0"]')).toHaveLength(1);
  for(let i=0;i<3;i++)press('ArrowUp');expect(document.activeElement).toBe(dialog()!.querySelector('input'));
 });
 it('pins without choosing and shows why a pin was refused',async()=>{
  const pinned=new Set(['🍕']);const toggle=vi.fn(async(emoji:string)=>{if(emoji==='🍔')throw new Error('Full');pinned.add(emoji);});
  const {button,dialog,onSelect}=open({view:'sheet',selected:'🎉',pins:{label:'Pin',doneLabel:'Done',hint:'Choose',has:emoji=>pinned.has(emoji),toggle}});
  const mode=Array.from(dialog()!.querySelectorAll('button')).find(node=>node.textContent==='Pin')!;mode.click();
  expect(button('name 🍕').getAttribute('aria-pressed')).toBe('true');expect(button('name 🎉').getAttribute('aria-pressed')).toBe('false');
  button('name 🌮').click();await vi.waitFor(()=>expect(button('name 🌮').getAttribute('aria-pressed')).toBe('true'));
  button('name 🍔').click();await vi.waitFor(()=>expect(dialog()!.querySelector('[role=status]')!.textContent).toBe('Full'));
  expect(button('name 🍔').getAttribute('aria-pressed')).toBe('false');expect(onSelect).not.toHaveBeenCalled();
  mode.click();expect(button('name 🎉').getAttribute('aria-pressed')).toBe('true');
 });
});
function pointer(el:HTMLElement,type:string,x=0,y=0){const event=new Event(type,{bubbles:true});Object.assign(event,{pointerType:'touch',clientX:x,clientY:y});el.dispatchEvent(event);}
it('opens after a deliberate hold, while movement and release cancel it',()=>{
 vi.useFakeTimers();const el=document.createElement('article');document.body.append(el);const open=vi.fn();const dispose=bindReactionGesture(el,open);
 pointer(el,'pointerdown');vi.advanceTimersByTime(499);expect(open).not.toHaveBeenCalled();vi.advanceTimersByTime(1);expect(open).toHaveBeenCalledWith(el);open.mockClear();
 pointer(el,'pointerdown');pointer(el,'pointermove',20);vi.advanceTimersByTime(600);expect(open).not.toHaveBeenCalled();
 pointer(el,'pointerdown');pointer(el,'pointerup');vi.advanceTimersByTime(600);expect(open).not.toHaveBeenCalled();dispose();
});
it('uses right click without taking over links or interactive touch controls',()=>{
 vi.useFakeTimers();const el=document.createElement('article');el.innerHTML='<a href="#">Link</a><button>Reply</button>';document.body.append(el);const open=vi.fn();const dispose=bindReactionGesture(el,open);
 const link=new MouseEvent('contextmenu',{bubbles:true,cancelable:true});el.querySelector('a')!.dispatchEvent(link);expect(link.defaultPrevented).toBe(false);
 pointer(el.querySelector('button')!,'pointerdown');vi.advanceTimersByTime(600);expect(open).not.toHaveBeenCalled();
 const context=new MouseEvent('contextmenu',{bubbles:true,cancelable:true});el.dispatchEvent(context);expect(context.defaultPrevented).toBe(true);expect(open).toHaveBeenCalledOnce();dispose();
});
