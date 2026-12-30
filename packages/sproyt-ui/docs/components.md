# Component contracts

Package exports: `@sproyt/ui/react`, `@sproyt/ui/vue`, `@sproyt/ui/styles.css`, `@sproyt/ui/tokens`.

## Shared catalog

| Component | Props and composition |
|---|---|
| Theme | `mode: light/dark/system`, `accent: citron/periwinkle`, `density: comfortable/compact`, `design: editorial/kretsrom`; children/default slot. `design` also reaches dialogs and other content outside the shell. |
| Button | `variant: primary/secondary/quiet/symbol/danger`, `busy`, `disabled`; native button attributes/events. Default type is button; submit explicitly. `symbol` keeps pressed controls visually quiet: provide an accessible name and distinguish state with icon shape plus `aria-pressed`. |
| TextField | `label`, `hint`, `error`, `id`, native input attributes. React forwards a ref; Vue forwards attributes to the input. |
| Form | native form attributes; one column with an even gap, capped at `--sp-form-width`. End with `.sp-form-actions`; only the submit button is `primary`. |
| SelectField, TextAreaField | `label`, `hint`, `error`, `id`, native attributes. Same label, edge and height as TextField. |
| FileField | `label`, `hint`, `error`, `id`, `buttonLabel`, `emptyLabel`, native file input attributes; the native input lies over the visible words, so the browser owns the file dialog and the text follows the app's language |
| CheckField | `label`, `hint`, `toggle`, native checkbox attributes. `toggle` shows a switch for a setting that applies at once; use a plain checkbox inside a form that is submitted. |
| ChoiceField | `label`, `options: {value,label,hint?}[]`, React `value`/`onChange(value)`, Vue `v-model`, `disabled`, `id`, `compact`. A radio group where each choice states its consequence. `compact` puts two to four single words side by side, such as Light, Dark and System. Use SelectField for a long or self-explanatory list. |
| PageHeader | `title`, `titleId`, `backLabel`; React `onBack`, `actions`; Vue `back` with `@back`, actions slot. Back action, title and actions share one line. The React ref is the heading, so the host can announce a new page by focusing it. |
| Section | `title`, `description`, `level: 2/3/4`; React `action`, Vue action slot for one quiet command about the whole group; groups rows and forms beneath a quiet label |
| Row | `label`, `detail`, `tone: default/danger`, native button attributes; React `leading`/`trailing`, Vue leading/trailing slots. A full-width button that leads somewhere. The detail describes the name without joining it. Use Button for an action that happens in place. |
| MenuItem | `icon`, `detail` (current state, such as «På» or a count), `tone: default/danger`, native button attributes. Place items directly in `.sp-menu`, with `<hr class="sp-menu-rule">` between groups. The icon gutter is reserved even without an icon. Two short, related items may share a line in `.sp-menu-pair`. |
| AppShell | `view: list/detail`, `navigationLabel`; React `header`, `navigation`, children; Vue named header/navigation and default slots |
| ConversationList | `items: {id,name,group,unread?,muted?}[]`, `selectedId`, `emptyLabel`; selection callback/event |
| Message | `author`, `time`, `dateTime?`, `status?`; body children/default slot; React `actions`, Vue actions slot for the primary toolbar; optional React `reactions`, Vue reactions slot below the body; optional React `authorContent` / Vue author slot replaces the default strong author label |
| Composer | controlled text, `label`, `placeholder`, `sendLabel`, `hint`, `disabled`, `busy`, `error`, `sendOnEnter`; React `leading` and `tools`, Vue leading/tools slots; `toolsLabel` labels the disclosure button |
| ThreadPane | `title`, `context`, `closeLabel`; React `parent`, `composer`, children, `onClose`; Vue parent/composer/default slots, `@close`. Escape closes; host restores focus. |
| EventCard | `title`, `when`, `where?`, controlled RSVP, `summary`, `label`, `options`, `disabled`; RSVP `yes/maybe/no` |
| Avatar | `name`; decorative initials |
| PersonList | `people: {id,name,detail?}[]`, `emptyLabel`; React actions(person), Vue actions slot with person |
| Dialog | `open`, `title`, `closeLabel`; React `onClose`, Vue `@close`; children/default slot |
| Status | `tone: info/error`; content children/default slot, live-region semantics |

`Composer` emits React `onSend(text)` / Vue `@send="handler"`. Ctrl/Cmd+Enter sends; plain Enter inserts a newline by default. `sendOnEnter` opts into Enter-send, Shift+Enter for newline. IME composition does not send. Disabled/busy/whitespace-only messages cannot send. The app controls clearing and retries.

`Message` shares a full-width, subtly tinted first grid row between identity and primary actions, with its separator above the sender. The decorative layer does not capture input; body and reactions retain the canvas background.

## Forms and settings pages

Wrap page and dialog content in `.sp-content` (Dialog does this itself). It gives headings and paragraphs their rhythm, and turns quiet buttons into link-coloured actions whose text meets the left edge of the text above. Compose a form from Form and the field components; do not style bare controls in the host. PersonList puts actions on the person's own column at every width: a few share the name's line, more wrap together beneath it.

```tsx
<Form onSubmit={save}>
  <TextField label="Name" value={name} onChange={event => setName(event.target.value)} />
  <SelectField label="Kind" value={kind} onChange={event => setKind(event.target.value)}>
    <option value="public">Open</option><option value="private">Private</option>
  </SelectField>
  <CheckField label="Notify members" checked={notify} onChange={event => setNotify(event.target.checked)} />
  <div className="sp-form-actions"><Button type="submit" variant="primary" busy={saving}>Save</Button></div>
</Form>
```

## React

```tsx
import {useState} from 'react';
import {Theme, Composer, EventCard} from '@sproyt/ui/react';
import type {Rsvp} from '@sproyt/ui/tokens';
import '@sproyt/ui/styles.css';

export function Example() {
  const [text,setText] = useState('');
  const [reply,setReply] = useState<Rsvp>();
  return <Theme mode="dark">
    <EventCard title="Dinner" when="Saturday, 18:00"
      value={reply} onChange={setReply}
      options={[{value:'yes',label:'Going'},{value:'maybe',label:'Maybe'},{value:'no',label:'Cannot attend'}]} />
    <Composer label="Message" value={text} onChange={setText}
      onSend={message=>{ console.log(message); setText(''); }} />
  </Theme>;
}
```

## Vue

```vue
<script setup lang="ts">
import {ref} from 'vue';
import {Theme, Composer, EventCard} from '@sproyt/ui/vue';
import type {Rsvp} from '@sproyt/ui/tokens';
import '@sproyt/ui/styles.css';
const text=ref('');
const reply=ref<Rsvp>();
function send(message:string){console.log(message);text.value='';}
</script>
<template>
  <Theme mode="dark">
    <EventCard title="Middag" when="Laurdag, 18:00" v-model="reply" />
    <Composer label="Melding" v-model="text" @send="send" />
  </Theme>
</template>
```

The console-only examples intentionally have no external side effects. Replace them with the host application's authorized send behavior and handle asynchronous failures explicitly. The package is ESM with TypeScript declarations; Vue components are compiled render functions and work inside ordinary SFC templates. React exports carry a client boundary for applications that use React Server Components.

## Composing a responsive conversation

Wrap the channel and optional thread in `.sp-discussion` with `data-thread-open="true"` when a thread is open. The channel wrapper uses `.sp-channel-pane`. `ThreadPane` occupies the second column at content widths of 780px or more, and replaces the channel below that threshold. AppShell navigation switches to explicit list/detail at app container widths of 900px or less. These are container widths, so the same behavior works inside desktop widgets.

The host owns parent/reply IDs, separate drafts per conversation and thread, reply counts, and focus restoration. Keep replies out of the root timeline, provide a reply-count button on the parent, and return focus to that button when closing a thread. Keep the channel mounted to retain its reading position.

Composer starts at one line and grows to 3½ lines, then scrolls internally. It shrinks after clearing and reflows when its container width changes. Put optional writing commands in `tools`: focus or typing reveals them, and an explicit + button also toggles them. Leaving an empty composer hides them. Keep selected attachments, errors, and reply context in `leading`, where they remain visible independently of tool disclosure. Send stays visible. Tool contents and labels belong to the host.

## Emoji picker
Both framework entry points export `openReactionPicker(anchor, options)` and `reactionEmoji`. The anchor is a message or button HTMLElement inside Theme. The returned function closes and disposes the picker. The picker has two views, and neither changes size or order while it is open:

- **Row** (default): the `steady` emoji, a divider, the person's `own`, and + for everything else. It is not modal. It opens above `beside` (default: the anchor), so the message stays readable. A press outside closes it, except inside the anchor or `keep`. Scrolling with the wheel also closes it.
- **Sheet** (+, or `view: 'sheet'`): search, category tabs, one scrolling list and the name of the emoji in focus. It is modal. At 600px or narrower it rests on the bottom of the visible screen, also when a keyboard covers the page. A touch device does not raise its keyboard until someone presses the search field.

`onSelect(emoji)` is required. Everything else is optional:

| Option | Use |
| --- | --- |
| `selected` | One emoji, or a function that tells if an emoji is chosen. Sets `aria-pressed`. |
| `steady`, `own` | `EmojiItem` tuples: emoji, accessible label and an optional `image` address. Defaults to six starters without `own`. Keep `steady` the same for everyone, and keep each place in `own` unless its emoji is replaced. |
| `groups` | `EmojiGroup` list: `label`, `icon`, `items` and an optional `action`. Put the most used first. Without it, `items` or the 24 starters are one group. An `action` is a button beside the title, such as one that creates an emoji; it closes the picker first and keeps an empty group visible. |
| `find(query)` | Returns the matches in order. The default compares text with the labels. |
| `pins` | `has`, async `toggle` and the labels for choosing what stays in the row. A rejected `toggle` shows its message. |
| `onClose` | Called once for every way of closing. |
| `title`, `searchLabel`, `searchPlaceholder`, `moreLabel`, `closeLabel`, `emptyLabel`, `resultsLabel` | Localized text. |

Have the emoji data ready before opening. Content that arrives late moves the targets under a finger. The host owns toggling, use counts and persistence. Use one memory for reactions and for writing.

An emoji the host has drawn itself has an `image` address in its tuple, and its text name, such as `:logo:`, as the emoji. The picker shows the image and returns the name. Show it elsewhere with `<img class="sp-emoji-image" width="20" height="20" alt=":logo:">`: the class follows the text size, and the attributes keep the image small without a stylesheet. Never insert a drawing's markup into the page.

Arrow keys move in the row and the grid, Enter in the search field takes the first match, and Escape closes. Focus returns to the anchor after a choice or Escape. Opening with a keyboard focuses the first emoji. After a press the first emoji has no focus ring, because a ring looks like a choice.

`Message` accepts `onReactionRequest(anchor)` in React and Vue. This requests the picker on context-menu activation or a 500ms touch hold, cancelled by movement over 10px, pointer cancellation, or release. Keep a visible reaction button for keyboard and assistive technology. Native links and fields retain their context menus.

Example: `openReactionPicker(anchor, {selected: message.emoji, onSelect: emoji => toggleReaction(message.id, emoji)})`. The demo allows one local reaction per message, including thread replies.

## Kretsrom

KretsromShell receives view (list/detail), masthead, directory, optional roomHeader and content. KretsromMessage receives author, time, avatar, body, actions, reactions and optional delivery status. React uses props and children. Vue provides named slots with default slots for content. KretsromComposerRow places the tools control before the text field and send control. The host supplies all three controls. Both frameworks share the kr-* layout in styles.css.


Message and KretsromMessage accept optional continuation (default false).
The host decides adjacency; this display variant suppresses repeated visible
author/avatar while retaining one independently focusable/touchable time,
delivery/edit status and actions per message. React headerActions / Vue
headerActions slot keeps compact menu controls outside repeated author content.
A continuation never merges messages, IDs or event handlers.
