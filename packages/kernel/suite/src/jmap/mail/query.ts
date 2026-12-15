import type { MailboxId, MessageId, ThreadId } from 'haraka/core'
import type { SearchQuery, TextField } from '#store'
import { hasFlag, uidsOf } from '#store'
import { type Args, isObject, optBool, optInt, optObject, optStr, optUint, str } from '../args.ts'
import type { JmapAccount } from '../account.ts'
import type { MethodContext } from '../dispatch.ts'
import { MethodError } from '../errors.ts'
import type { AccountResolver } from '../standard.ts'
import type { EmailRec } from '../view.ts'
import { flagOf, indexes } from './email.ts'

/** Results are cut here when the client asks for more (RFC 8620 §5.5 lets the server limit). */
export const MAX_QUERY_LIMIT = 1000
const INDEX_PAGE = 500

/** Sort keys are stored `i;unicode-casemap`-mapped (equal to `i;ascii-casemap` on ASCII); `i;octet` cannot be honoured. */
export const COLLATIONS = ['i;ascii-casemap', 'i;unicode-casemap']

type Filter = Readonly<Record<string, unknown>>

const TEXT_CONDITIONS: Readonly<Record<string, TextField>> = {
  text: 'text',
  from: 'from',
  to: 'to',
  cc: 'cc',
  bcc: 'bcc',
  subject: 'subject',
  body: 'body',
}

const CONDITIONS = new Set([
  'inMailbox',
  'inMailboxOtherThan',
  'before',
  'after',
  'minSize',
  'maxSize',
  'allInThreadHaveKeyword',
  'someInThreadHaveKeyword',
  'noneInThreadHaveKeyword',
  'hasKeyword',
  'notKeyword',
  'hasAttachment',
  'header',
  ...Object.keys(TEXT_CONDITIONS),
])

function utc(value: unknown, name: string): number {
  const ms = typeof value === 'string' && /Z$/.test(value) ? Date.parse(value) : Number.NaN
  if (Number.isNaN(ms)) throw new MethodError('invalidArguments', `${name} must be a UTCDate`)
  return ms
}

/** The text leaves of a filter as store queries, keyed by their JSON so each runs once. */
function textQueries(filter: Filter, into = new Map<string, SearchQuery>()): Map<string, SearchQuery> {
  if ('operator' in filter) {
    for (const c of (filter.conditions as Filter[]) ?? []) textQueries(c, into)
    return into
  }
  for (const [k, v] of Object.entries(filter)) {
    if (k in TEXT_CONDITIONS) {
      if (typeof v !== 'string') throw new MethodError('invalidArguments', `${k} must be a string`)
      into.set(JSON.stringify([k, v]), { key: 'text', field: TEXT_CONDITIONS[k] as TextField, value: v })
    } else if (k === 'header') {
      if (!Array.isArray(v) || !v.length || v.length > 2 || !v.every((x) => typeof x === 'string'))
        throw new MethodError('invalidArguments', 'header must be [name] or [name, value]')
      into.set(JSON.stringify([k, v]), { key: 'header', name: v[0] as string, value: (v[1] as string) ?? '' })
    }
  }
  return into
}

/** Conditions and sort properties on values an email never changes (RFC 8620 §5.6 upToId). */
const IMMUTABLE = new Set([
  'before',
  'after',
  'minSize',
  'maxSize',
  'hasAttachment',
  'header',
  ...Object.keys(TEXT_CONDITIONS),
])
const IMMUTABLE_SORT = new Set(['receivedAt', 'size', 'from', 'to', 'subject', 'sentAt'])

function immutable(filter: Filter | null, sort: unknown): boolean {
  const conditions = (f: Filter): boolean =>
    'operator' in f ? (f.conditions as Filter[]).every(conditions) : Object.keys(f).every((k) => IMMUTABLE.has(k))
  const sorts = Array.isArray(sort) ? sort : []
  return (!filter || conditions(filter)) && sorts.every((s) => IMMUTABLE_SORT.has((s as Filter).property as string))
}

const THREAD_KEYWORDS = ['allInThreadHaveKeyword', 'someInThreadHaveKeyword', 'noneInThreadHaveKeyword']

/** Whether an email's match or sort position depends on the other emails of its thread. */
function threadWide(filter: Filter | null, sort: unknown): boolean {
  const conditions = (f: Filter): boolean =>
    'operator' in f ? (f.conditions as Filter[]).some(conditions) : THREAD_KEYWORDS.some((k) => k in f)
  const sorts = Array.isArray(sort) ? sort : []
  return (
    (!!filter && conditions(filter)) || sorts.some((s) => THREAD_KEYWORDS.includes((s as Filter).property as string))
  )
}

function usesAttachment(filter: Filter): boolean {
  if ('operator' in filter) return ((filter.conditions as Filter[]) ?? []).some(usesAttachment)
  return 'hasAttachment' in filter
}

export interface Evaluated {
  readonly ids: EmailRec[]
  readonly total: number
}

/**
 * Evaluates `Email/query` filter and sort over the account view. Text conditions go to the store's search (the
 * SearchIndex candidates, verified against the stored text: 08 §6.3) once each; the rest is evaluated here.
 */
export async function evaluate(account: JmapAccount, args: Args, ctx: MethodContext): Promise<EmailRec[]> {
  const view = account.view
  const filter = optObject(args, 'filter')
  const textHits = new Map<string, Set<MessageId>>()
  if (filter) {
    validate(filter)
    for (const [k, q] of textQueries(filter)) {
      const hits = new Set<MessageId>()
      for (const { mailbox, uids } of await account.store.searchAccount(null, q, ctx.signal))
        for (const uid of uidsOf(uids)) {
          const id = view.byCopy.get(`${mailbox}\u0000${uid}`)
          if (id) hits.add(id)
        }
      textHits.set(k, hits)
    }
  }
  const attachment = account.attachments
  if (filter && usesAttachment(filter)) {
    const missing = [...view.emails.values()].filter((r) => !attachment.has(r.id))
    // a page at a time: an index carries the message's text, and only the flag is kept
    for (let i = 0; i < missing.length; i += INDEX_PAGE)
      for (const [id, index] of await indexes(account, missing.slice(i, i + INDEX_PAGE), ctx))
        attachment.set(id, index.hasAttachment)
  }
  const compile = (f: Filter): ((rec: EmailRec) => boolean) => {
    if ('operator' in f) {
      const subs = (f.conditions as Filter[]).map(compile)
      if (f.operator === 'AND') return (rec) => subs.every((fn) => fn(rec))
      if (f.operator === 'OR') return (rec) => subs.some((fn) => fn(rec))
      return (rec) => !subs.some((fn) => fn(rec))
    }
    const checks: ((rec: EmailRec) => boolean)[] = []
    for (const [k, v] of Object.entries(f)) {
      switch (k) {
        case 'inMailbox':
          checks.push((rec) => rec.copies.some((c) => c.mailbox === v))
          break
        case 'inMailboxOtherThan': {
          const excluded = new Set(v as string[])
          checks.push((rec) => rec.copies.some((c) => !excluded.has(c.mailbox)))
          break
        }
        case 'before': {
          const bound = utc(v, k)
          checks.push((rec) => rec.receivedAt < bound)
          break
        }
        case 'after': {
          const bound = utc(v, k)
          checks.push((rec) => rec.receivedAt >= bound)
          break
        }
        case 'minSize': {
          const min = v as number
          checks.push((rec) => rec.size >= min)
          break
        }
        case 'maxSize': {
          const max = v as number
          checks.push((rec) => rec.size < max)
          break
        }
        case 'allInThreadHaveKeyword':
        case 'someInThreadHaveKeyword':
        case 'noneInThreadHaveKeyword': {
          const flag = flagOf(v as string)
          const all = k === 'allInThreadHaveKeyword'
          const negate = k === 'noneInThreadHaveKeyword'
          const has = (r: EmailRec) => r.copies.some((c) => hasFlag(c.flags, flag))
          checks.push((rec) => {
            const members = view.threadEmails(rec.threadId)
            const matched = all ? members.every(has) : members.some(has)
            return negate ? !matched : matched
          })
          break
        }
        case 'hasKeyword': {
          const flag = flagOf(v as string)
          checks.push((rec) => rec.copies.some((c) => hasFlag(c.flags, flag)))
          break
        }
        case 'notKeyword': {
          const flag = flagOf(v as string)
          checks.push((rec) => !rec.copies.some((c) => hasFlag(c.flags, flag)))
          break
        }
        case 'hasAttachment': {
          const want = v as boolean
          checks.push((rec) => (attachment.get(rec.id) ?? false) === want)
          break
        }
        default: {
          const hits = textHits.get(JSON.stringify([k, v]))
          checks.push(hits ? (rec) => hits.has(rec.id) : () => false)
          break
        }
      }
    }
    if (checks.length === 0) return () => true
    if (checks.length === 1) return checks[0] as (rec: EmailRec) => boolean
    return (rec) => {
      for (const check of checks) if (!check(rec)) return false
      return true
    }
  }
  const topMailbox = (f: Filter | null): MailboxId | null => {
    if (!f) return null
    if (!('operator' in f)) return typeof f.inMailbox === 'string' ? (f.inMailbox as MailboxId) : null
    if (f.operator !== 'AND') return null
    for (const c of f.conditions as Filter[]) {
      const mb = topMailbox(c)
      if (mb !== null) return mb
    }
    return null
  }
  const match = filter ? compile(filter) : null
  const scopeMailbox = topMailbox(filter)
  const recs: EmailRec[] = []
  if (scopeMailbox !== null) {
    const ids = view.byMailbox.get(scopeMailbox)
    if (ids) {
      for (const id of ids) {
        const rec = view.emails.get(id)
        if (rec && (!match || match(rec))) recs.push(rec)
      }
    }
  } else if (match) {
    for (const rec of view.emails.values()) if (match(rec)) recs.push(rec)
  } else {
    recs.push(...view.emails.values())
  }
  return recs.toSorted(comparator(account, args.sort))
}

function validate(f: Filter): void {
  if ('operator' in f) {
    if (!['AND', 'OR', 'NOT'].includes(f.operator as string))
      throw new MethodError('unsupportedFilter', `operator ${String(f.operator)}`)
    if (!Array.isArray(f.conditions) || !f.conditions.every(isObject))
      throw new MethodError('invalidArguments', 'conditions must be a list of filters')
    for (const c of f.conditions as Filter[]) validate(c)
    return
  }
  for (const [k, v] of Object.entries(f)) {
    if (!CONDITIONS.has(k)) throw new MethodError('unsupportedFilter', `unknown condition ${k}`)
    if ((k === 'minSize' || k === 'maxSize') && (!Number.isSafeInteger(v) || (v as number) < 0))
      throw new MethodError('invalidArguments', `${k} must be an UnsignedInt`)
    if (k === 'inMailboxOtherThan' && (!Array.isArray(v) || !v.every((x) => typeof x === 'string')))
      throw new MethodError('invalidArguments', `${k} must be a list of ids`)
    if (k === 'hasAttachment' && typeof v !== 'boolean')
      throw new MethodError('invalidArguments', `${k} must be a boolean`)
    if ((k === 'inMailbox' || k.endsWith('Keyword')) && typeof v !== 'string')
      throw new MethodError('invalidArguments', `${k} must be a string`)
    if (k === 'before' || k === 'after') utc(v, k)
  }
}

function comparator(account: JmapAccount, sort: unknown) {
  const view = account.view
  const list = sort === undefined || sort === null ? [{ property: 'receivedAt', isAscending: false }] : sort
  if (!Array.isArray(list)) throw new MethodError('invalidArguments', 'sort must be a list')
  const keys = list.map((s) => {
    if (!isObject(s) || typeof s.property !== 'string') throw new MethodError('invalidArguments', 'bad sort')
    if (s.collation !== undefined && !COLLATIONS.includes(s.collation as string))
      throw new MethodError('unsupportedSort', `collation ${String(s.collation)}`)
    const keyword = typeof s.keyword === 'string' ? flagOf(s.keyword) : null
    const value = ((): ((r: EmailRec) => number | string) => {
      switch (s.property) {
        case 'receivedAt':
          return (r) => r.receivedAt
        case 'size':
          return (r) => r.size
        case 'sentAt':
          return (r) => r.sort.date
        case 'from':
          return (r) => r.sort.displayFrom
        case 'to':
          return (r) => r.sort.displayTo
        case 'subject':
          return (r) => r.sort.subject
        case 'hasKeyword':
        case 'allInThreadHaveKeyword':
        case 'someInThreadHaveKeyword': {
          if (keyword === null) throw new MethodError('invalidArguments', `${s.property} needs a keyword`)
          const has = (r: EmailRec) => r.copies.some((c) => hasFlag(c.flags, keyword))
          if (s.property === 'hasKeyword') return (r) => (has(r) ? 1 : 0)
          const all = s.property === 'allInThreadHaveKeyword'
          return (r) => {
            const members = view.threadEmails(r.threadId)
            return (all ? members.every(has) : members.some(has)) ? 1 : 0
          }
        }
        default:
          throw new MethodError('unsupportedSort', `cannot sort by ${s.property}`)
      }
    })()
    return { value, asc: s.isAscending !== false }
  })
  return (a: EmailRec, b: EmailRec) => {
    for (const { value, asc } of keys) {
      const x = value(a)
      const y = value(b)
      if (x !== y) return (x < y ? -1 : 1) * (asc ? 1 : -1)
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  }
}

function collapse(recs: readonly EmailRec[]): EmailRec[] {
  const seen = new Set<ThreadId>()
  return recs.filter((r) => {
    if (seen.has(r.threadId)) return false
    seen.add(r.threadId)
    return true
  })
}

export function queryMethods(resolve: AccountResolver) {
  const synced = async (ctx: MethodContext, args: Args) => {
    const account = await resolve(ctx, str(args, 'accountId'))
    await account.view.sync(ctx.signal)
    return account
  }

  async function results(account: JmapAccount, args: Args, ctx: MethodContext) {
    const all = await evaluate(account, args, ctx)
    return optBool(args, 'collapseThreads', false) ? collapse(all) : all
  }

  async function query(args: Args, ctx: MethodContext) {
    const account = await synced(ctx, args)
    const recs = await results(account, args, ctx)
    let position = optInt(args, 'position') ?? 0
    const anchor = optStr(args, 'anchor')
    const requested = optUint(args, 'limit')
    const limit = Math.min(requested ?? MAX_QUERY_LIMIT, MAX_QUERY_LIMIT)
    if (anchor !== null) {
      const at = recs.findIndex((r) => r.id === anchor)
      if (at < 0) throw new MethodError('anchorNotFound')
      position = Math.max(0, at + (optInt(args, 'anchorOffset') ?? 0))
    } else if (position < 0) position = Math.max(0, recs.length + position)
    return {
      accountId: account.id,
      queryState: String(account.view.states.Email),
      canCalculateChanges: true,
      position,
      ids: recs.slice(position, position + limit).map((r) => r.id),
      ...(optBool(args, 'calculateTotal', false) ? { total: recs.length } : {}),
      ...(requested === limit ? {} : { limit }),
    }
  }

  /**
   * RFC 8620 §5.6. Every email changed since the old state is reported removed; those in the new results are added
   * back at their index. With collapseThreads or a thread keyword condition the rule covers every email of a changed
   * thread.
   */
  async function queryChanges(args: Args, ctx: MethodContext) {
    const account = await synced(ctx, args)
    const sinceRaw = str(args, 'sinceQueryState')
    const since = /^(0|[1-9]\d{0,18})$/.test(sinceRaw) ? BigInt(sinceRaw) : null
    const max = optUint(args, 'maxChanges')
    const emails = await account.view.changes('Email', since, null, ctx.signal)
    const changed = new Set([...emails.created, ...emails.updated, ...emails.destroyed])
    const recs = await results(account, args, ctx)
    const removed = new Set([...emails.updated, ...emails.destroyed])
    const threads = new Set<ThreadId>()
    if (optBool(args, 'collapseThreads', false) || threadWide(optObject(args, 'filter'), args.sort)) {
      const t = await account.view.changes('Thread', since, null, ctx.signal)
      for (const id of [...t.updated, ...t.destroyed, ...t.created]) threads.add(id as ThreadId)
      for (const id of changed) {
        const rec = account.view.emails.get(id as MessageId)
        if (rec) threads.add(rec.threadId)
      }
      for (const thread of threads) for (const id of account.view.threads.get(thread) ?? []) removed.add(id)
    }
    const upToId = immutable(optObject(args, 'filter'), args.sort) ? optStr(args, 'upToId') : null
    const added: { id: string; index: number }[] = []
    for (const [index, rec] of recs.entries()) {
      if (changed.has(rec.id) || threads.has(rec.threadId)) added.push({ id: rec.id, index })
      if (rec.id === upToId) break
    }
    if (max !== null && removed.size + added.length > max) throw new MethodError('tooManyChanges')
    return {
      accountId: account.id,
      oldQueryState: sinceRaw,
      newQueryState: String(account.view.states.Email),
      removed: [...removed],
      added,
      ...(optBool(args, 'calculateTotal', false) ? { total: recs.length } : {}),
    }
  }

  return { query, queryChanges, results }
}
