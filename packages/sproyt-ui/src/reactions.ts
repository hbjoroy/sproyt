export const reactionEmoji = [
 ['👍','Tommel opp, ja, bra'],['❤️','Hjarte, glad i, love'],['😂','Latter, morsomt'],['🎉','Feiring, hurra'],['😮','Overraska, wow'],['🙏','Takk, please'],
 ['😊','Smil, glad'],['😍','Forelska'],['🤔','Tenker, spørsmål'],['😢','Trist'],['😎','Kul'],['🔥','Eld, fire'],['👏','Applaus'],['💯','Hundre, perfekt'],['✅','Ferdig, yes'],['👀','Ser, eyes'],['☕','Kaffi, coffee'],['🍰','Kake'],['🌊','Sjø, bølgje'],['🚶','Tur, gå'],['🌞','Sol'],['💪','Sterk'],['🤗','Klem'],['👋','Hei, ha det']
] as const;
/** `image` is for an emoji the host has drawn itself. `emoji` is then its name in text, such as `:logo:`. */
export type EmojiItem = readonly [emoji: string, label: string, image?: string];
export interface EmojiGroup {
  readonly label: string; readonly icon: string; readonly items: ReadonlyArray<EmojiItem>;
  /** A button beside the title. It closes the picker first. The group is shown even when it is empty. */
  readonly action?: { readonly label: string; readonly run: () => void };
}

export interface ReactionPickerOptions {
  onSelect: (emoji: string) => void;
  onClose?: () => void;
  /** The current choice, or a test for hosts that allow several. */
  selected?: string | ((emoji: string) => boolean);
  /** `row` shows a few choices beside the message; `sheet` opens the whole set at once. */
  view?: 'row' | 'sheet';
  /** First in the row. Keep these the same for everyone, so a place can be learned. */
  steady?: ReadonlyArray<EmojiItem>;
  /** The person's own, after a divider. */
  own?: ReadonlyArray<EmojiItem>;
  /** The sheet, one tab per group. `items` is a shortcut for a single group. */
  groups?: ReadonlyArray<EmojiGroup>;
  items?: ReadonlyArray<EmojiItem>;
  /** Replaces the plain text match over every group. */
  find?: (query: string) => ReadonlyArray<EmojiItem>;
  /** The row floats above this element instead of above the anchor. */
  beside?: HTMLElement;
  /** Presses inside this element leave the row open. The anchor always does. */
  keep?: HTMLElement;
  /** Lets people choose what stays in the row. A rejected change shows its message. */
  pins?: { label: string; doneLabel: string; hint: string; has: (emoji: string) => boolean; toggle: (emoji: string) => Promise<unknown> | void };
  title?: string; moreLabel?: string; searchLabel?: string; searchPlaceholder?: string; closeLabel?: string; emptyLabel?: string; resultsLabel?: string;
}

const columns = 8;
const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = '') => {
  const node = document.createElement(tag); node.className = className; if (text) node.textContent = text; return node;
};
const control = (className: string, text: string, label: string) => {
  const node = element('button', className, text); node.type = 'button'; node.setAttribute('aria-label', label); node.title = label; return node;
};

/** A drawn emoji always has a size of its own, so a missing stylesheet can never show it large. */
const emojiImage = (source: string) => {
  const image = element('img', 'sp-emoji-image'); image.src = source; image.alt = ''; image.width = image.height = 24; image.draggable = false; return image;
};

/**
 * A shared picker for React, Vue and other DOM applications. It opens as one row that covers
 * nothing else, and the last button opens the whole set. Nothing in it moves while it is open:
 * the sheet has one height, and results and errors have their own places. Returns a close function.
 */
export function openReactionPicker(anchor: HTMLElement, options: ReactionPickerOptions): () => void {
  const theme = anchor.closest<HTMLElement>('.sp-theme');
  if (!theme) return () => {};
  const host = anchor.closest<HTMLElement>('dialog[open]') ?? theme;
  const title = options.title ?? 'Reager på meldinga';
  const groups = options.groups ?? [{ label: title, icon: '😀', items: options.items ?? reactionEmoji }];
  const steady = options.steady ?? groups[0]!.items.slice(0, 6);
  const previous = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
  const pressed = (emoji: string) => typeof options.selected === 'function' ? options.selected(emoji) : options.selected === emoji;
  let current: HTMLDialogElement | undefined;
  let release = () => {};
  let closed = false;
  // A ring around the first choice helps on a keyboard, but looks like a choice after a press.
  const cause = window.event;
  const quiet = !(cause instanceof KeyboardEvent || (cause instanceof MouseEvent && cause.detail === 0))
    && (cause instanceof MouseEvent || matchMedia('(pointer: coarse)').matches);
  const start = (dialog: HTMLElement, first?: HTMLElement | null) => (quiet ? dialog : first ?? dialog).focus({ preventScroll: true });

  const close = (restore = true) => {
    if (closed) return;
    // Safari returns focus to the opener when a dialog closes, also when the person has moved on to the draft.
    closed = true; release(); if (restore) current?.close(); current?.remove();
    if (restore) (previous?.isConnected ? previous : anchor.matches('button') ? anchor : anchor.querySelector('button'))?.focus({ preventScroll: true });
    options.onClose?.();
  };
  const choose = (emoji: string) => { close(); options.onSelect(emoji); };
  const choice = ([emoji, label, image]: EmojiItem) => {
    const button = control('sp-emoji', image ? '' : emoji, label); button.value = emoji; button.setAttribute('aria-pressed', String(pressed(emoji)));
    if (image) button.append(emojiImage(image));
    return button;
  };
  const mount = (view: 'row' | 'sheet') => {
    release(); current?.close(); current?.remove();
    const dialog = element('dialog', 'sp-reaction-picker'); dialog.dataset.view = view; dialog.setAttribute('aria-label', title); dialog.tabIndex = -1;
    current = dialog; host.append(dialog); return dialog;
  };
  const visible = () => {
    const view = window.visualViewport;
    const left = view?.offsetLeft ?? 0, top = view?.offsetTop ?? 0, width = view?.width ?? innerWidth, height = view?.height ?? innerHeight;
    return { left, top, right: left + width, bottom: top + height, width, height };
  };
  // Correct by the measured offset, because a contained ancestor can own fixed positioning.
  const move = (dialog: HTMLElement, x: number, y: number) => {
    dialog.style.left = `${x}px`; dialog.style.top = `${y}px`;
    const box = dialog.getBoundingClientRect();
    if (box.left !== x) dialog.style.left = `${2 * x - box.left}px`;
    if (box.top !== y) dialog.style.top = `${2 * y - box.top}px`;
  };
  const between = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));

  const openRow = () => {
    const dialog = mount('row');
    const row = element('div', 'sp-emoji-row'); row.setAttribute('role', 'group'); row.setAttribute('aria-label', title);
    row.append(...steady.map(choice));
    if (options.own?.length) { const line = element('span', 'sp-emoji-divider'); line.setAttribute('aria-hidden', 'true'); row.append(line, ...options.own.map(choice)); }
    const more = control('sp-emoji-more', '+', options.moreLabel ?? 'Fleire emoji'); more.setAttribute('aria-haspopup', 'dialog');
    row.append(more); dialog.append(row);
    const place = () => {
      const area = visible(), target = (options.beside ?? anchor).getBoundingClientRect(), box = dialog.getBoundingClientRect();
      move(dialog, between(anchor.getBoundingClientRect().left, area.left + 8, area.right - box.width - 8), between(target.top - box.height - 6, area.top + 8, area.bottom - box.height - 8));
    };
    row.onclick = event => {
      const button = (event.target as Element).closest('button');
      if (button === more) openSheet(); else if (button) choose(button.value);
    };
    const keys = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
      if (!dialog.contains(event.target as Node)) return;
      const step = event.key === 'ArrowRight' || (event.key === 'Tab' && !event.shiftKey) ? 1 : event.key === 'ArrowLeft' || event.key === 'Tab' ? -1 : 0;
      if (!step) return;
      event.preventDefault();
      const buttons = Array.from(row.querySelectorAll('button'));
      const next = buttons.indexOf(event.target as HTMLButtonElement) + step;
      buttons[next < 0 ? buttons.length - 1 : next % buttons.length]!.focus();
    };
    const outside = (event: Event) => {
      const target = event.target as Node;
      // The message's other actions may be used beside the row, but a dialog they open replaces it.
      const beside = options.keep?.contains(target) && !(target as Element).closest?.('dialog');
      if (!dialog.contains(target) && !anchor.contains(target) && !beside) close(false);
    };
    document.addEventListener('keydown', keys, true); document.addEventListener('pointerdown', outside, true); document.addEventListener('focusin', outside, true); document.addEventListener('wheel', outside, { capture: true, passive: true });
    window.addEventListener('resize', place); window.visualViewport?.addEventListener('resize', place);
    release = () => {
      document.removeEventListener('keydown', keys, true); document.removeEventListener('pointerdown', outside, true); document.removeEventListener('focusin', outside, true); document.removeEventListener('wheel', outside, true);
      window.removeEventListener('resize', place); window.visualViewport?.removeEventListener('resize', place);
    };
    // Opening can add actions under the message, and the conversation settles one frame later. Show the row then.
    dialog.style.opacity = '0';
    dialog.show(); place(); start(dialog, row.querySelector('button'));
    requestAnimationFrame(() => requestAnimationFrame(() => { if (dialog.isConnected) place(); dialog.style.opacity = ''; }));
  };

  const openSheet = () => {
    const dialog = mount('sheet');
    const head = element('header', 'sp-emoji-head');
    const search = element('input', 'sp-input'); search.type = 'search'; search.autocomplete = 'off'; search.enterKeyHint = 'done';
    search.placeholder = options.searchPlaceholder ?? options.searchLabel ?? 'Finn emoji'; search.setAttribute('aria-label', options.searchLabel ?? 'Finn emoji');
    const shut = control('sp-button', '×', options.closeLabel ?? 'Lukk'); shut.onclick = () => close();
    head.append(search, shut);
    const tabs = element('div', 'sp-emoji-tabs'); tabs.setAttribute('role', 'group'); tabs.setAttribute('aria-label', 'Kategoriar');
    const list = element('div', 'sp-emoji-list'), results = element('div', 'sp-emoji-list'); results.hidden = true;
    const foot = element('footer', 'sp-emoji-foot'), note = element('span', 'sp-emoji-note'); note.setAttribute('role', 'status'); foot.append(note);
    const lines = new Map<HTMLElement, HTMLButtonElement[][]>([[list, []], [results, []]]);
    const section = (label: string, items: ReadonlyArray<EmojiItem>, into: HTMLElement, action?: EmojiGroup['action']) => {
      const part = element('section', 'sp-emoji-section'), grid = element('div', 'sp-emoji-grid');
      part.setAttribute('aria-label', label); part.style.setProperty('--sp-emoji-lines', String(Math.ceil(items.length / columns)));
      const buttons = items.map(choice); buttons.forEach(button => { button.tabIndex = -1; });
      for (let index = 0; index < buttons.length; index += columns) lines.get(into)!.push(buttons.slice(index, index + columns));
      const heading = element('div', 'sp-emoji-heading'); heading.append(element('h3', 'sp-emoji-title', label));
      if (action) {
        const button = element('button', 'sp-button', action.label); button.type = 'button'; button.dataset.variant = 'quiet';
        button.onclick = () => { close(); action.run(); };
        heading.append(button); part.style.setProperty('--sp-emoji-heading', '44px');
      }
      grid.append(...buttons); part.append(heading, grid); into.append(part); return part;
    };
    const sections = groups.filter(group => group.items.length || group.action).map(group => {
      const part = section(group.label, group.items, list, group.action), tab = control('sp-emoji-tab', group.icon, group.label);
      tab.onclick = () => { if (search.value) { search.value = ''; draw(); } list.scrollTop = part.offsetTop; mark(); };
      tabs.append(tab); return { part, tab };
    });
    const mark = () => {
      const end = list.scrollTop + list.clientHeight >= list.scrollHeight - 1;
      const passed = sections.filter(({ part }) => part.offsetTop <= list.scrollTop + 8);
      const active = end && list.scrollTop > 0 ? sections.at(-1) : passed.at(-1) ?? sections[0];
      for (const item of sections) item.tab.setAttribute('aria-current', String(item === active && results.hidden));
    };
    const plain = (query: string) => groups.flatMap(group => group.items).filter(([emoji, label], index, all) =>
      `${emoji} ${label}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()) && all.findIndex(item => item[0] === emoji) === index);
    const reach = () => { const first = lines.get(results.hidden ? list : results)![0]?.[0]; if (first) first.tabIndex = 0; };
    const draw = () => {
      const query = search.value.trim();
      results.replaceChildren(); lines.set(results, []); results.hidden = !query; list.hidden = Boolean(query);
      if (query) {
        const found = (options.find ?? plain)(query);
        if (found.length) section(options.resultsLabel ?? 'Treff', found, results);
        else results.append(element('p', 'sp-help', options.emptyLabel ?? 'Ingen treff. Prøv eit anna ord.'));
        results.scrollTop = 0;
        // Enter takes the first match, so name it.
        if (!pinning) note.textContent = found[0]?.[1] ?? '';
      } else if (!pinning) note.textContent = '';
      reach(); mark(); if (pinning) showPins();
    };
    search.oninput = draw;

    let pinning = false, waiting = false;
    const showPins = () => dialog.querySelectorAll<HTMLButtonElement>('.sp-emoji').forEach(button =>
      button.setAttribute('aria-pressed', String(pinning ? options.pins!.has(button.value) : pressed(button.value))));
    const name = (target: EventTarget | null) => {
      const button = (target as Element | null)?.closest?.('.sp-emoji');
      if (button && !pinning) note.textContent = button.getAttribute('aria-label');
    };
    if (options.pins) {
      const pins = options.pins, toggle = element('button', 'sp-button', pins.label); toggle.type = 'button'; toggle.dataset.variant = 'quiet'; toggle.setAttribute('aria-pressed', 'false');
      toggle.onclick = () => {
        pinning = !pinning; dialog.dataset.pinning = String(pinning); toggle.textContent = pinning ? pins.doneLabel : pins.label;
        toggle.setAttribute('aria-pressed', String(pinning)); note.textContent = pinning ? pins.hint : ''; showPins();
      };
      foot.append(toggle);
    }
    const pin = async (emoji: string) => {
      if (waiting) return;
      waiting = true; note.textContent = options.pins!.hint;
      try { await options.pins!.toggle(emoji); } catch (error) { note.textContent = error instanceof Error ? error.message : String(error); }
      waiting = false; showPins();
    };
    dialog.onclick = event => {
      const button = (event.target as Element).closest<HTMLButtonElement>('.sp-emoji');
      if (button) { if (pinning) void pin(button.value); else choose(button.value); return; }
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) close();
    };
    dialog.onpointerover = event => { if (event.pointerType === 'mouse') name(event.target); };
    dialog.oncancel = event => { event.preventDefault(); close(); };
    dialog.addEventListener('focusin', event => {
      const button = (event.target as Element).closest<HTMLButtonElement>('.sp-emoji');
      if (!button) return;
      dialog.querySelectorAll<HTMLButtonElement>('.sp-emoji[tabindex="0"]').forEach(item => { item.tabIndex = -1; });
      button.tabIndex = 0; name(button);
    });
    dialog.onkeydown = event => {
      const rows = lines.get(results.hidden ? list : results)!;
      if (event.target === search) {
        if (event.key === 'Enter' && search.value.trim()) { event.preventDefault(); rows[0]?.[0]?.click(); }
        if (event.key === 'ArrowDown') { event.preventDefault(); rows[0]?.[0]?.focus(); }
        return;
      }
      if (event.target === dialog && event.key.startsWith('Arrow')) { event.preventDefault(); rows[0]?.[0]?.focus(); return; }
      const row = rows.findIndex(line => line.includes(event.target as HTMLButtonElement));
      if (row < 0 || !event.key.startsWith('Arrow')) return;
      event.preventDefault();
      const column = rows[row]!.indexOf(event.target as HTMLButtonElement);
      if (event.key === 'ArrowUp' && row === 0) { search.focus(); return; }
      const next = event.key === 'ArrowRight' ? rows[row]![column + 1] ?? rows[row + 1]?.[0]
        : event.key === 'ArrowLeft' ? rows[row]![column - 1] ?? rows[row - 1]?.at(-1)
        : (line => line?.[Math.min(column, line.length - 1)])(rows[row + (event.key === 'ArrowDown' ? 1 : -1)]);
      next?.focus();
    };
    list.onscroll = mark;

    const narrow = matchMedia('(max-width: 600px)');
    const place = () => {
      const area = visible();
      if (narrow.matches) {
        // The sheet rests on whatever covers the bottom of the page, such as a keyboard.
        dialog.dataset.dock = 'bottom'; dialog.style.height = `${Math.round(Math.min(innerHeight * .66, area.height - 12))}px`;
        move(dialog, area.left, area.bottom - dialog.getBoundingClientRect().height); return;
      }
      delete dialog.dataset.dock; dialog.style.height = `${Math.min(440, area.height - 24)}px`;
      const target = (options.beside ?? anchor).getBoundingClientRect(), box = dialog.getBoundingClientRect();
      const above = target.top - box.height - 8, below = target.bottom + 8;
      move(dialog, between(anchor.getBoundingClientRect().left, area.left + 12, area.right - box.width - 12),
        above >= area.top + 12 ? above : below + box.height <= area.bottom - 12 ? below : between(above, area.top + 12, area.bottom - box.height - 12));
    };
    window.addEventListener('resize', place); window.visualViewport?.addEventListener('resize', place); window.visualViewport?.addEventListener('scroll', place);
    release = () => {
      window.removeEventListener('resize', place); window.visualViewport?.removeEventListener('resize', place); window.visualViewport?.removeEventListener('scroll', place);
    };
    dialog.append(head, tabs, list, results, foot); dialog.showModal(); place(); draw();
    // A phone would raise its keyboard over the sheet, so typing waits until someone asks for it.
    if (matchMedia('(pointer: coarse)').matches) start(dialog, lines.get(list)![0]?.[0]); else search.focus();
  };

  if (options.view === 'sheet') openSheet(); else openRow();
  return () => close();
}
/** Long press cancels on movement, so ordinary touch scrolling still works. */
export function bindReactionGesture(element:HTMLElement,open:(anchor:HTMLElement)=>void){
 let timer:ReturnType<typeof setTimeout>|undefined;let x=0,y=0;let suppress=false;
 const cancel=()=>{clearTimeout(timer);timer=undefined;};
 const down=(e:PointerEvent)=>{suppress=false;if(e.pointerType!=='touch'||(e.target as Element).closest('button,a,input,textarea,select'))return;x=e.clientX;y=e.clientY;timer=setTimeout(()=>{suppress=true;open(element);},500);};
 const move=(e:PointerEvent)=>{if(Math.hypot(e.clientX-x,e.clientY-y)>10)cancel();};
 const context=(e:MouseEvent)=>{if((e.target as Element).closest('a,input,textarea,select'))return;e.preventDefault();cancel();if(!suppress)open(element);suppress=true;};
 const click=(e:MouseEvent)=>{if(suppress){e.preventDefault();e.stopPropagation();suppress=false;}};
 element.addEventListener('pointerdown',down);element.addEventListener('pointermove',move);element.addEventListener('pointerup',cancel);element.addEventListener('pointercancel',cancel);element.addEventListener('contextmenu',context);element.addEventListener('click',click,true);
 return()=>{cancel();element.removeEventListener('pointerdown',down);element.removeEventListener('pointermove',move);element.removeEventListener('pointerup',cancel);element.removeEventListener('pointercancel',cancel);element.removeEventListener('contextmenu',context);element.removeEventListener('click',click,true);};
}
