/** Keyboard shortcuts, after Fastmail and Gmail. `?` shows this table in the app. */
export type Command =
  | 'next'
  | 'prev'
  | 'open'
  | 'back'
  | 'reply'
  | 'replyAll'
  | 'forward'
  | 'archive'
  | 'delete'
  | 'flag'
  | 'markRead'
  | 'markUnread'
  | 'markAllRead'
  | 'spam'
  | 'search'
  | 'compose'
  | 'help'
  | 'select'
  | 'selectAll'
  | 'extendDown'
  | 'extendUp'
  | 'move'
  | 'undo'
  | 'send'
  | 'goInbox'
  | 'goDrafts'
  | 'goSent'
  | 'goArchive'
  | 'goTrash'
  | 'goCalendar'
  | 'goContacts'
  | 'today'
  | 'nextPeriod'
  | 'prevPeriod'
  | 'dayView'
  | 'weekView'
  | 'monthView'
  | 'agendaView'
  | 'newEvent'
  | 'newContact'

export interface KeyInput {
  readonly key: string
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  /** The focused element is a text field or contenteditable. */
  readonly inField?: boolean
}

export const SHORTCUTS: readonly (readonly [keys: string, command: Command, label: string])[] = [
  ['j', 'next', 'Next conversation'],
  ['k', 'prev', 'Previous conversation'],
  ['o / Enter', 'open', 'Open conversation'],
  ['u / Esc', 'back', 'Back to the list'],
  ['r', 'reply', 'Reply'],
  ['a', 'replyAll', 'Reply all'],
  ['f', 'forward', 'Forward'],
  ['e', 'archive', 'Archive'],
  ['#', 'delete', 'Delete'],
  ['s', 'flag', 'Flag or unflag'],
  ['Shift+I', 'markRead', 'Mark read'],
  ['Shift+U', 'markUnread', 'Mark unread'],
  ['Shift+C', 'markAllRead', 'Mark all in the folder as read'],
  ['!', 'spam', 'Report spam'],
  ['x', 'select', 'Select conversation'],
  ['* a', 'selectAll', 'Select all'],
  ['Shift+↓ / Shift+↑', 'extendDown', 'Extend the selection'],
  ['m', 'move', 'Move to folder'],
  ['z', 'undo', 'Undo'],
  ['/', 'search', 'Search'],
  ['c', 'compose', 'Compose'],
  ['Ctrl+Enter', 'send', 'Send (in compose)'],
  ['g i / g d / g s / g a / g t', 'goInbox', 'Go to Inbox, Drafts, Sent, Archive, Trash'],
  ['g c / g p', 'goCalendar', 'Go to Calendar, Contacts'],
  ['?', 'help', 'Show shortcuts'],
]

export const CALENDAR_SHORTCUTS: readonly (readonly [keys: string, command: Command, label: string])[] = [
  ['t', 'today', 'Today'],
  ['n / j / →', 'nextPeriod', 'Next day, week or month'],
  ['p / k / ←', 'prevPeriod', 'Previous day, week or month'],
  ['d / 1', 'dayView', 'Day view'],
  ['w / 2', 'weekView', 'Week view'],
  ['m / 3', 'monthView', 'Month view'],
  ['a / 4', 'agendaView', 'Agenda'],
  ['c', 'newEvent', 'New event'],
  ['/', 'search', 'Search calendar'],
]

export const CONTACTS_SHORTCUTS: readonly (readonly [keys: string, command: Command, label: string])[] = [
  ['c', 'newContact', 'New contact'],
  ['/', 'search', 'Search contacts'],
]

/** Which screen the keys are for: each has its own single-key commands; `g` and `?` work everywhere. */
export type KeyMode = 'mail' | 'calendar' | 'contacts'

const CALENDAR: Readonly<Record<string, Command>> = {
  t: 'today',
  n: 'nextPeriod',
  j: 'nextPeriod',
  ArrowRight: 'nextPeriod',
  p: 'prevPeriod',
  k: 'prevPeriod',
  ArrowLeft: 'prevPeriod',
  d: 'dayView',
  '1': 'dayView',
  w: 'weekView',
  '2': 'weekView',
  m: 'monthView',
  '3': 'monthView',
  a: 'agendaView',
  '4': 'agendaView',
  c: 'newEvent',
  '/': 'search',
  Escape: 'back',
  '?': 'help',
}

const CONTACTS: Readonly<Record<string, Command>> = {
  c: 'newContact',
  '/': 'search',
  Escape: 'back',
  '?': 'help',
}

const SINGLE: Readonly<Record<string, Command>> = {
  j: 'next',
  ArrowDown: 'next',
  k: 'prev',
  ArrowUp: 'prev',
  o: 'open',
  Enter: 'open',
  u: 'back',
  Escape: 'back',
  r: 'reply',
  a: 'replyAll',
  f: 'forward',
  e: 'archive',
  y: 'archive',
  '#': 'delete',
  Delete: 'delete',
  s: 'flag',
  I: 'markRead',
  U: 'markUnread',
  C: 'markAllRead',
  '!': 'spam',
  x: 'select',
  m: 'move',
  z: 'undo',
  '/': 'search',
  c: 'compose',
  '?': 'help',
}

const AFTER_G: Readonly<Record<string, Command>> = {
  i: 'goInbox',
  d: 'goDrafts',
  s: 'goSent',
  a: 'goArchive',
  t: 'goTrash',
  c: 'goCalendar',
  p: 'goContacts',
}

/** Turns key presses into commands; holds the `g` and `*` prefixes for one following key. */
export class KeyMap {
  #prefix: string | null = null

  command(ev: KeyInput, mode: KeyMode = 'mail'): Command | null {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') return mode === 'mail' ? 'send' : null
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return null
    if (ev.inField) return ev.key === 'Escape' ? 'back' : null
    if (ev.shiftKey && mode === 'mail' && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp'))
      return ev.key === 'ArrowDown' ? 'extendDown' : 'extendUp'
    const prefix = this.#prefix
    this.#prefix = null
    if (prefix === 'g') return AFTER_G[ev.key] ?? null
    if (prefix === '*') return ev.key === 'a' ? 'selectAll' : null
    if (ev.key === 'g' || (ev.key === '*' && mode === 'mail')) {
      this.#prefix = ev.key
      return null
    }
    return ({ mail: SINGLE, calendar: CALENDAR, contacts: CONTACTS }[mode][ev.key] ?? null) as Command | null
  }
}
