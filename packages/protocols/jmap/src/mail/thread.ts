import type { MessageId, ThreadId } from '@haraka/core'
import type { MessageIndex } from '@haraka/message-index'
import { type Args, optObject, optStrList, str } from '../args.ts'
import type { MethodContext, MethodSpec } from '../dispatch.ts'
import { MethodError } from '../errors.ts'
import { CAP } from '../protocol.ts'
import { type AccountResolver, changesArgs, getArgs, pick } from '../standard.ts'
import type { EmailRec } from '../view.ts'
import { indexes } from './email.ts'

export function threadMethods(resolve: AccountResolver): [string, MethodSpec][] {
  const synced: AccountResolver = async (ctx, id) => {
    const account = await resolve(ctx, id)
    await account.view.sync(ctx.signal)
    return account
  }

  async function get(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, synced, {
      allowAll: false,
      properties: ['id', 'emailIds'],
    })
    const list: Record<string, unknown>[] = []
    const notFound: string[] = []
    for (const id of ids ?? []) {
      const emails = account.view.threadEmails(id as ThreadId)
      if (!emails.length) notFound.push(id)
      else list.push(pick({ id, emailIds: emails.map((r) => r.id) }, properties))
    }
    return { accountId: account.id, state: String(account.view.states.Thread), list, notFound }
  }

  async function changes(args: Args, ctx: MethodContext) {
    const { account, since, maxChanges } = await changesArgs(args, ctx, synced)
    return { accountId: account.id, ...(await account.view.changes('Thread', since, maxChanges, ctx.signal)) }
  }

  return [
    ['Thread/get', { capability: CAP.mail, handler: get }],
    ['Thread/changes', { capability: CAP.mail, handler: changes }],
  ]
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

/** The search terms of a filter's text conditions, for highlighting. */
export function searchTerms(filter: Readonly<Record<string, unknown>> | null, fields: readonly string[]): string[] {
  if (!filter) return []
  if ('operator' in filter) {
    if (filter.operator === 'NOT') return []
    return ((filter.conditions as Record<string, unknown>[]) ?? []).flatMap((c) => searchTerms(c, fields))
  }
  return fields.flatMap((f) =>
    typeof filter[f] === 'string' ? (filter[f] as string).split(/\s+/).filter((t) => t.length > 0) : [],
  )
}

/** Wraps each term occurrence in `<mark>`; null when no term occurs (RFC 8621 §5). */
export function highlight(text: string, terms: readonly string[]): string | null {
  if (!terms.length) return null
  const lower = text.toLowerCase()
  const marks: [number, number][] = []
  for (const term of terms) {
    const t = term.toLowerCase()
    for (let at = lower.indexOf(t); at >= 0; at = lower.indexOf(t, at + t.length)) marks.push([at, at + t.length])
  }
  if (!marks.length) return null
  marks.sort((a, b) => a[0] - b[0])
  let out = ''
  let pos = 0
  for (const [start, end] of marks) {
    if (start < pos) continue
    out += `${escapeHtml(text.slice(pos, start))}<mark>${escapeHtml(text.slice(start, end))}</mark>`
    pos = end
  }
  return out + escapeHtml(text.slice(pos))
}

/** A preview-sized window of the body around the first match. */
function previewWindow(body: string, terms: readonly string[], size = 200): string {
  const lower = body.toLowerCase()
  const first = Math.min(...terms.map((t) => lower.indexOf(t.toLowerCase())).filter((i) => i >= 0))
  const flat = (s: string) => s.replace(/\s+/g, ' ').trim()
  if (!Number.isFinite(first)) return flat(body.slice(0, size))
  const start = Math.max(0, first - 40)
  return flat(body.slice(start, start + size))
}

export function snippetMethods(resolve: AccountResolver): [string, MethodSpec][] {
  async function get(args: Args, ctx: MethodContext) {
    const account = await resolve(ctx, str(args, 'accountId'))
    await account.view.sync(ctx.signal)
    const emailIds = optStrList(args, 'emailIds')
    if (!emailIds) throw new MethodError('invalidArguments', 'emailIds must be given')
    if (emailIds.length > ctx.limits.maxObjectsInGet) throw new MethodError('requestTooLarge')
    const filter = optObject(args, 'filter')
    const subjectTerms = searchTerms(filter, ['text', 'subject'])
    const bodyTerms = searchTerms(filter, ['text', 'body'])
    const recs: EmailRec[] = []
    const notFound: string[] = []
    for (const raw of emailIds) {
      const rec = account.view.emails.get((ctx.resolveId(raw) ?? raw) as MessageId)
      if (rec) recs.push(rec)
      else notFound.push(raw)
    }
    const idx = await indexes(account, recs, ctx)
    const list = recs.map((rec) => {
      const index = idx.get(rec.id) as MessageIndex
      return {
        emailId: rec.id,
        subject: highlight(index.text.subject, subjectTerms),
        preview: highlight(previewWindow(index.text.body, bodyTerms), bodyTerms),
      }
    })
    return { accountId: account.id, list, notFound: notFound.length ? notFound : null }
  }
  return [['SearchSnippet/get', { capability: CAP.mail, handler: get }]]
}
