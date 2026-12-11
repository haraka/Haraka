import type { MailboxName, NotifySpec, SearchSource } from '../ast.ts'
import { AUTH, type CommandSpec, type Ctx } from './context.ts'
import { fetchItems } from './fetch.ts'
import { Fail, type Reader } from './reader.ts'
import { searchProgram, searchReturn } from './search.ts'
import { mailbox } from './values.ts'

type Group = NotifySpec['groups'][number]
type NotifyEvent = Exclude<Group['events'], 'NONE'>[number]

const EVENTS = new Map<string, NotifyEvent>(
  (
    [
      'MessageNew',
      'MessageExpunge',
      'FlagChange',
      'AnnotationChange',
      'MailboxName',
      'SubscriptionChange',
      'MailboxMetadataChange',
      'ServerMetadataChange',
    ] as const
  ).map((e) => [e.toUpperCase(), e]),
)

/** one-or-more-mailbox = mailbox / "(" mailbox *(SP mailbox) ")" (RFC 5465 §8). */
function mailboxes(r: Reader, ctx: Ctx): MailboxName[] {
  return r.peek() === 0x28 ? r.list(() => mailbox(r, ctx)) : [mailbox(r, ctx)]
}

/** filter-mailboxes (RFC 5465 §8), with RFC 7377's `subtree-one` when `multisearch`. */
function filter(r: Reader, ctx: Ctx, multisearch: boolean): SearchSource {
  const word = r.word()
  switch (word) {
    case 'SELECTED':
    case 'SELECTED-DELAYED':
    case 'INBOXES':
    case 'PERSONAL':
    case 'SUBSCRIBED':
      return { filter: word.toLowerCase() as SearchSource['filter'] }
    case 'SUBTREE-ONE':
      if (!multisearch) throw new Fail('subtree-one is a MULTISEARCH filter')
      r.sp()
      return { filter: 'subtree-one', mailboxes: mailboxes(r, ctx) }
    case 'SUBTREE':
    case 'MAILBOXES':
      r.sp()
      return { filter: word.toLowerCase() as 'subtree' | 'mailboxes', mailboxes: mailboxes(r, ctx) }
    default:
      throw new Fail(`Unknown mailbox filter ${word}`)
  }
}

function event(r: Reader, ctx: Ctx, out: { fetch?: Group['fetch'] }): NotifyEvent {
  const word = r.word()
  const found = EVENTS.get(word)
  if (!found) throw new Fail(`Unknown event ${word}`)
  if (found === 'MessageNew' && r.peek() === 0x20 && r.peek(1) === 0x28) {
    r.sp()
    out.fetch = fetchItems(r, ctx)
  }
  return found
}

/**
 * events = "(" event *(SP event) ")" / "NONE". The RFC's own examples (§6) leave the parentheses out, so a bare event
 * list up to the group's ")" is accepted too (quirks table: notify-events).
 */
function events(r: Reader, ctx: Ctx): { events: Group['events']; fetch?: Group['fetch'] } {
  const out: { fetch?: Group['fetch'] } = {}
  if (r.peek() === 0x28) {
    const list = r.list(() => event(r, ctx, out))
    return { events: list, ...out }
  }
  if (nextWord(r) === 'NONE') {
    r.word()
    return { events: 'NONE' }
  }
  const list = [event(r, ctx, out)]
  while (r.peek() === 0x20) {
    r.sp()
    list.push(event(r, ctx, out))
  }
  return { events: list, ...out }
}

/** NOTIFY (RFC 5465 §8): `NONE`, or `SET [STATUS]` and event groups. */
const notify: CommandSpec = {
  verb: 'NOTIFY',
  states: AUTH,
  parse: (r, ctx) => {
    r.sp()
    const word = r.word()
    if (word === 'NONE') return { name: 'NOTIFY', spec: 'NONE' }
    if (word !== 'SET') throw new Fail('Expected SET or NONE')
    r.sp()
    let status = false
    if (r.peek() !== 0x28) {
      if (r.word() !== 'STATUS') throw new Fail('Expected STATUS or an event group')
      status = true
      r.sp()
    }
    const groups: Group[] = []
    do {
      r.char('(')
      r.enter()
      const mailboxes = filter(r, ctx, false)
      r.sp()
      groups.push({ mailboxes, ...events(r, ctx) })
      r.char(')')
      r.leave()
    } while (r.maybeSp())
    return { name: 'NOTIFY', spec: { status, groups } }
  },
}

/** ESEARCH (RFC 7377 §2): `IN (source...)`, return options, then a search program. */
const esearch: CommandSpec = {
  verb: 'ESEARCH',
  states: AUTH,
  parse: (r, ctx) => {
    let sources: SearchSource[] = [{ filter: 'selected' }]
    const p = r.pos
    r.sp()
    if (nextWord(r) === 'IN') {
      r.word()
      r.sp()
      r.char('(')
      r.enter()
      sources = [filter(r, ctx, true)]
      while (r.maybeSp()) sources.push(filter(r, ctx, true))
      r.char(')')
      r.leave()
    } else r.pos = p
    const ret = searchReturn(r, ctx) ?? []
    r.sp()
    const { charset, keys } = searchProgram(r, ctx)
    return { name: 'ESEARCH', sources, return: ret, charset, keys }
  },
}

/** The letters at the cursor, upper-cased, without consuming them. */
function nextWord(r: Reader): string {
  let word = ''
  for (let i = 0, c = r.peek(); (c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a; c = r.peek(++i))
    word += String.fromCharCode(c)
  return word.toUpperCase()
}

/** mechanism = "INTERNAL" / 1*(ALPHA / DIGIT / "-" / ".") (RFC 4467 §9). */
function mechanism(r: Reader): string {
  const m = r.atom().toUpperCase()
  if (!/^[A-Z0-9.-]+$/.test(m)) throw new Fail('Invalid URLAUTH mechanism')
  return m
}

/** RFC 4467 §9: RESETKEY, GENURLAUTH and URLFETCH. */
const urlauth: readonly CommandSpec[] = [
  {
    verb: 'RESETKEY',
    states: AUTH,
    parse: (r, ctx) => {
      if (!r.maybeSp()) return { name: 'RESETKEY', mailbox: null, mechanisms: [] }
      const box = mailbox(r, ctx)
      const mechanisms: string[] = []
      while (r.maybeSp()) mechanisms.push(mechanism(r))
      return { name: 'RESETKEY', mailbox: box, mechanisms }
    },
  },
  {
    verb: 'GENURLAUTH',
    states: AUTH,
    parse: (r) => {
      const urls: { url: string; mechanism: string }[] = []
      do {
        r.sp()
        const url = r.astring()
        r.sp()
        urls.push({ url, mechanism: mechanism(r) })
      } while (r.peek() === 0x20)
      return { name: 'GENURLAUTH', urls }
    },
  },
  {
    verb: 'URLFETCH',
    states: AUTH,
    parse: (r) => {
      const urls: string[] = []
      do {
        r.sp()
        urls.push(r.astring())
      } while (r.peek() === 0x20)
      return { name: 'URLFETCH', urls }
    },
  },
]

export const laterCommands: Readonly<Record<string, readonly CommandSpec[]>> = {
  NOTIFY: [notify],
  MULTISEARCH: [esearch],
  URLAUTH: urlauth,
}
