import { shortcuts } from './keys.i18n.ts'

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
  | 'snooze'
  | 'search'
  | 'compose'
  | 'help'
  | 'palette'
  | 'select'
  | 'selectAll'
  | 'extendDown'
  | 'extendUp'
  | 'move'
  | 'label'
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
  | 'goFiles'
  | 'up'
  | 'details'
  | 'download'
  | 'rename'
  | 'copy'
  | 'newFolder'
  | 'upload'
  | 'share'
  | 'restore'

export type ShortcutLabel = Exclude<keyof typeof shortcuts.en, `key.${string}`>

export interface KeyInput {
  readonly key: string
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  /** The focused element is a text field or contenteditable. */
  readonly inField?: boolean
}

/**
 * The keys of a shortcut, as groups separated by a comma, each a list of alternatives separated by a slash. An
 * alternative joins a chord with `+` and a sequence with `>`. Key names are lower case (`enter`) and shown by
 * {@link shortcutKeys}, which writes them in the language on screen.
 */
export type KeyGroups = readonly (readonly string[])[]

/** One row of a shortcut table: its keys, the command, and the catalog key of its description. */
export type ShortcutRow = readonly [keys: KeyGroups, command: Command, label: ShortcutLabel]

export const SHORTCUTS: readonly ShortcutRow[] = [
  [[['j']], 'next', 'mail.next'],
  [[['k']], 'prev', 'mail.prev'],
  [[['o', 'enter']], 'open', 'mail.open'],
  [[['u', 'esc']], 'back', 'mail.back'],
  [[['r']], 'reply', 'mail.reply'],
  [[['a']], 'replyAll', 'mail.replyAll'],
  [[['f']], 'forward', 'mail.forward'],
  [[['e', 'y']], 'archive', 'mail.archive'],
  [[['#']], 'delete', 'mail.delete'],
  [[['s']], 'flag', 'mail.flag'],
  [[['shift+I']], 'markRead', 'mail.markRead'],
  [[['shift+U']], 'markUnread', 'mail.markUnread'],
  [[['shift+C']], 'markAllRead', 'mail.markAllRead'],
  [[['!']], 'spam', 'mail.spam'],
  [[['b']], 'snooze', 'mail.snooze'],
  [[['x']], 'select', 'mail.select'],
  [[['*>a']], 'selectAll', 'mail.selectAll'],
  [[['shift+↓', 'shift+↑']], 'extendDown', 'mail.extendDown'],
  [[['m']], 'move', 'mail.move'],
  [[['l']], 'label', 'mail.label'],
  [[['z']], 'undo', 'mail.undo'],
  [[['/']], 'search', 'mail.search'],
  [[['c']], 'compose', 'mail.compose'],
  [[['ctrl+enter']], 'send', 'mail.send'],
  [[['g>i', 'g>d', 'g>s', 'g>a', 'g>t']], 'goInbox', 'mail.goInbox'],
  [[['g>c', 'g>p', 'g>f']], 'goCalendar', 'mail.goCalendar'],
  [[['ctrl+K', 'meta+K']], 'palette', 'mail.palette'],
  [[['?']], 'help', 'mail.help'],
]

export const CALENDAR_SHORTCUTS: readonly ShortcutRow[] = [
  [[['t']], 'today', 'calendar.today'],
  [[['n', 'j', '→']], 'nextPeriod', 'calendar.nextPeriod'],
  [[['p', 'k', '←']], 'prevPeriod', 'calendar.prevPeriod'],
  [[['d', '1']], 'dayView', 'calendar.dayView'],
  [[['w', '2']], 'weekView', 'calendar.weekView'],
  [[['m', '3']], 'monthView', 'calendar.monthView'],
  [[['a', '4']], 'agendaView', 'calendar.agendaView'],
  [[['c']], 'newEvent', 'calendar.newEvent'],
  [[['/']], 'search', 'calendar.search'],
  [[['esc']], 'back', 'calendar.back'],
]

export const CONTACTS_SHORTCUTS: readonly ShortcutRow[] = [
  [[['c']], 'newContact', 'contacts.newContact'],
  [[['/']], 'search', 'contacts.search'],
  [[['esc']], 'back', 'contacts.back'],
]

export const FILES_SHORTCUTS: readonly ShortcutRow[] = [
  [
    [
      ['j', '↓'],
      ['k', '↑'],
    ],
    'next',
    'files.next',
  ],
  [[['shift+↓', 'shift+↑']], 'extendDown', 'files.extendDown'],
  [[['x']], 'select', 'files.select'],
  [[['*>a', 'ctrl+A']], 'selectAll', 'files.selectAll'],
  [[['o', 'enter']], 'open', 'files.open'],
  [[['u']], 'up', 'files.up'],
  [[['esc']], 'back', 'files.back'],
  [[['i']], 'details', 'files.details'],
  [[['d']], 'download', 'files.download'],
  [[['r', 'f2']], 'rename', 'files.rename'],
  [[['m']], 'move', 'files.move'],
  [[['shift+C']], 'copy', 'files.copy'],
  [[['c']], 'newFolder', 'files.newFolder'],
  [[['shift+U']], 'upload', 'files.upload'],
  [[['s']], 'share', 'files.share'],
  [[['#', 'delete']], 'delete', 'files.delete'],
  [[['shift+R']], 'restore', 'files.restore'],
  [[['z']], 'undo', 'files.undo'],
  [[['/']], 'search', 'files.search'],
  [[['g>t']], 'goTrash', 'files.goTrash'],
  [[['?']], 'help', 'files.help'],
]

const KEY_NAMES: Readonly<Record<string, string>> = { ctrl: 'Ctrl', meta: '⌘', f2: 'F2' }

/** Key names that differ by language; every other key reads the same. */
function keyName(key: string): string {
  switch (key) {
    case 'enter':
      return shortcuts.t('key.enter')
    case 'esc':
      return shortcuts.t('key.esc')
    case 'shift':
      return shortcuts.t('key.shift')
    case 'delete':
      return shortcuts.t('key.delete')
    default:
      return KEY_NAMES[key] ?? key
  }
}

/** A chord (`shift+enter`) or a sequence (`g>i`) with its key names in the language on screen. */
function combo(alternative: string): string {
  return alternative
    .split('>')
    .map((chord) => chord.split('+').map(keyName).join('+'))
    .join(' ')
}

/** The keys of a shortcut as the help table shows them: `o / Entrée`, `j / ↓, k / ↑`. */
export const shortcutKeys = (groups: KeyGroups): string =>
  groups.map((alternatives) => alternatives.map(combo).join(' / ')).join(', ')

/** The description of a shortcut in the language on screen. */
export const shortcutLabel = (label: ShortcutLabel): string => shortcuts.t(label)

/** Which screen the keys are for: each has its own single-key commands; `g` and `?` work everywhere. */
export type KeyMode = 'mail' | 'calendar' | 'contacts' | 'files'

const FILES: Readonly<Record<string, Command>> = {
  j: 'next',
  ArrowDown: 'next',
  k: 'prev',
  ArrowUp: 'prev',
  x: 'select',
  o: 'open',
  Enter: 'open',
  u: 'up',
  Escape: 'back',
  i: 'details',
  d: 'download',
  r: 'rename',
  F2: 'rename',
  m: 'move',
  C: 'copy',
  c: 'newFolder',
  U: 'upload',
  s: 'share',
  '#': 'delete',
  Delete: 'delete',
  R: 'restore',
  z: 'undo',
  '/': 'search',
  '?': 'help',
}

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
  b: 'snooze',
  x: 'select',
  m: 'move',
  l: 'label',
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
  f: 'goFiles',
}

/** Turns key presses into commands; holds the `g` and `*` prefixes for one following key. */
export class KeyMap {
  #prefix: string | null = null

  command(ev: KeyInput, mode: KeyMode = 'mail'): Command | null {
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === 'k') return 'palette'
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') return mode === 'mail' ? 'send' : null
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === 'a' && mode === 'files' && !ev.inField)
      return 'selectAll'
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return null
    if (ev.inField) return ev.key === 'Escape' ? 'back' : null
    if (ev.shiftKey && (mode === 'mail' || mode === 'files') && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp'))
      return ev.key === 'ArrowDown' ? 'extendDown' : 'extendUp'
    const prefix = this.#prefix
    this.#prefix = null
    if (prefix === 'g') return AFTER_G[ev.key] ?? null
    if (prefix === '*') return ev.key === 'a' ? 'selectAll' : null
    if (ev.key === 'g' || (ev.key === '*' && (mode === 'mail' || mode === 'files'))) {
      this.#prefix = ev.key
      return null
    }
    return ({ mail: SINGLE, calendar: CALENDAR, contacts: CONTACTS, files: FILES }[mode][ev.key] ??
      null) as Command | null
  }
}
