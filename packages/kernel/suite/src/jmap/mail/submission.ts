import { randomBytes } from 'node:crypto'
import type {
  Address,
  AuthIdentity,
  Cancellable,
  DomainName,
  MessageId,
  PrincipalId,
  QueueId,
  TraceId,
} from 'haraka/core'
import type { SubmissionFilter } from 'haraka/core/submission'
import { addressWithALabel } from 'haraka/idna'
import { Address as EmailAddress } from '@haraka/email-address'
import type { MessageIndex } from '@haraka/message-index'
import type { Destination, QueueStore } from 'haraka/queue'
import { type DkimKeyStore, signAuthored } from 'haraka/outbound'
import { sessionAuthResults } from 'haraka/mailauth/authserv'
import { forgedAuthResults, mapFields, withoutFields } from '../../header-fields.ts'
import type { TrustedAuthserv } from '../../auth-results.ts'
import { checkSubmission, submissionRight } from '#store'
import { type MaskedEmailStore, maskedSendAs } from '#auth'
import { type Args, isObject, optObject, optStrList, str } from '../args.ts'
import { JmapAccount, newObjectId, type StoredObject } from '../account.ts'
import type { MethodContext, MethodSpec } from '../dispatch.ts'
import { invalidProperties, MethodError, SetError } from '../errors.ts'
import { objectChanges, objectGet, visible } from '../objects.ts'
import { CAP } from '../protocol.ts'
import { type AccountResolver, checkState, page, SetResult, setArgs } from '../standard.ts'
import { readAll } from './body.ts'
import { indexes } from './email.ts'
import { asAddresses, utcDate } from './headers.ts'
import { autosaveRecipients } from '../contacts.ts'
import type { SharingContext } from '../share.ts'
import { identitiesOf, maySendAs, usableIn } from './identity.ts'

export const SUBMISSION_PROPERTIES = [
  'id',
  'identityId',
  'emailId',
  'threadId',
  'envelope',
  'sendAt',
  'undoStatus',
  'deliveryStatus',
  'dsnBlobIds',
  'mdnBlobIds',
]

export const MAX_RECIPIENTS = 100

/** The core `Address` shape for a `user@host` (submission addresses are checked to have one `@` first). */
export function address(typed: string): Address {
  // RFC 5891 §5: the queue, the route and the delivery step know one form of a domain, the A-label
  const email = addressWithALabel(typed)
  const at = email.lastIndexOf('@')
  const user = email.slice(0, at)
  const host = email.slice(at + 1).toLowerCase()
  return {
    address: email,
    user,
    host,
    original: email,
    isNull: () => email === '',
    format: () => `<${email}>`,
  }
}

/** Where a recipient's copy goes. The default hands every recipient to outbound SMTP by MX. */
export type SubmissionRoute = (rcpt: Address, signal?: Cancellable) => Destination | Promise<Destination>

export const defaultRoute: SubmissionRoute = (rcpt) => ({
  class: 'remote',
  domain: rcpt.host as string,
  transport: 'smtp',
  relay: null,
})

/** The directory's answer for a domain: `local` and `alias` domains are delivered here, others leave by MX. */
export type DomainLookup = (domain: string, signal?: Cancellable) => Promise<{ readonly kind: string } | null>

/**
 * Routes like the SMTP queue default: recipients in a local or alias domain of the directory go to the
 * `local` class (the delivery step), the rest to `remote` by MX.
 */
export function directoryRoute(lookup: DomainLookup): SubmissionRoute {
  return async (rcpt, signal) => {
    const domain = String(rcpt.host).toLowerCase()
    const info = await lookup(domain, signal)
    return info !== null && info.kind !== 'relay'
      ? { class: 'local', domain, transport: 'store', relay: null }
      : { class: 'remote', domain, transport: 'smtp', relay: null }
  }
}

export interface Envelope {
  readonly mailFrom: { readonly email: string; readonly parameters: Record<string, string | null> | null }
  readonly rcptTo: readonly { readonly email: string; readonly parameters: Record<string, string | null> | null }[]
}

/** `s` is exactly one RFC 5321 mailbox: it becomes an SMTP command line (§4.1.2), so no controls or brackets. */
export const isMailbox = (s: string): boolean => {
  try {
    return s !== '' && new EmailAddress(s).address === s
  } catch {
    return false
  }
}
/** RFC 5321 §4.1.2 esmtp-keyword and esmtp-value (UTF-8 allowed, RFC 6531 §3.3). */
const PARAM_KEY = /^[A-Za-z0-9][A-Za-z0-9-]*$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: an esmtp-value excludes controls, space and `=`
const PARAM_VALUE = /^[^\s=\x00-\x1f\x7f]+$/

const validParams = (p: Record<string, unknown> | null) =>
  Object.entries(p ?? {}).every(
    ([k, v]) => PARAM_KEY.test(k) && (v === null || (typeof v === 'string' && PARAM_VALUE.test(v))),
  )

function envelopeArg(v: unknown): Envelope | null {
  if (v === undefined || v === null) return null
  const addr = (a: unknown) =>
    isObject(a) &&
    typeof a.email === 'string' &&
    (a.parameters === undefined || a.parameters === null || (isObject(a.parameters) && validParams(a.parameters)))
  if (!isObject(v) || !addr(v.mailFrom) || !Array.isArray(v.rcptTo) || !v.rcptTo.every(addr))
    throw invalidProperties(['envelope'])
  const from = (v.mailFrom as { email: string }).email
  // the null reverse-path is the empty address
  if (from !== '' && !isMailbox(from)) throw invalidProperties(['envelope'], 'bad mailFrom address')
  const norm = (a: { email: string; parameters?: Record<string, string | null> | null }) => ({
    email: a.email,
    parameters: a.parameters ?? null,
  })
  return {
    mailFrom: norm(v.mailFrom as { email: string }),
    rcptTo: (v.rcptTo as { email: string }[]).map(norm),
  }
}

const params = (p: Record<string, string | null> | null) =>
  Object.fromEntries(Object.entries(p ?? {}).map(([k, v]) => [k.toUpperCase(), v === null ? true : v])) as Record<
    string,
    string | true
  >

const fieldsOf = (message: Uint8Array, drop: (field: string) => boolean): string =>
  withoutFields(Buffer.from(message).toString('latin1'), drop)

const named = (name: RegExp) => (field: string) => name.test(field)

/** RFC 8621 §7.5: Bcc is never sent; every other byte goes as stored. */
export function withoutBcc(message: Uint8Array): Uint8Array {
  return new Uint8Array(Buffer.from(fieldsOf(message, named(/^bcc[ \t]*:/i)), 'latin1'))
}

/**
 * RFC 5322 §3.6.2: a message sent on behalf of the From address names the actual sender. Any Sender field the client
 * wrote is replaced, so the header always names the authenticated user.
 */
export function withSender(message: Uint8Array, sender: string): Uint8Array {
  return new Uint8Array(Buffer.from(`Sender: ${sender}\r\n${fieldsOf(message, named(/^sender[ \t]*:/i))}`, 'latin1'))
}

/**
 * RFC 8601 §5, as an SMTP submission gets it: this server's Authentication-Results on top (`auth=pass`), and each field
 * the client wrote with this server's authserv-id, which a local recipient's reader would trust, renamed.
 */
export function withOwnAuthResults(message: Uint8Array, id: string): Uint8Array {
  const kept = mapFields(Buffer.from(message).toString('latin1'), forgedAuthResults(id))
  return new Uint8Array(Buffer.from(`Authentication-Results: ${sessionAuthResults(id, true)}\r\n${kept}`, 'latin1'))
}

/** The user who sent it, also in another's account (audit; the From may be the account owner's). */
function submitter(ctx: MethodContext): AuthIdentity {
  const owner = ctx.principal
  return {
    principal: (owner.principalId ?? owner.username) as PrincipalId,
    account: owner.accountId,
    username: owner.username,
    authzid: null,
    mechanism: 'jmap',
    credential: 'token',
    tenant: null,
    domain: (owner.username.split('@')[1] ?? null) as DomainName | null,
  }
}

/**
 * Hands one message to the outbound queue as the authenticated user, DKIM-signed for its From domain with `keys`;
 * returns its trace id.
 */
export async function enqueueMessage(
  queue: QueueStore,
  route: SubmissionRoute,
  account: JmapAccount,
  envelope: Envelope,
  bytes: Uint8Array,
  note: Readonly<Record<string, string>>,
  ctx: MethodContext,
  opts: { readonly holdUntil?: number | undefined; readonly keys?: DkimKeyStore | undefined } = {},
): Promise<{ readonly traceId: TraceId; readonly queueIds: string[] }> {
  const { holdUntil, keys } = opts
  const signed = keys ? await signAuthored(bytes, keys, ctx.signal) : null
  if (signed && !signed.signed)
    ctx.log.debug(`no DKIM signature added for ${signed.domain ?? 'a From without a domain'}: no key, or one is there`)
  const message = signed?.message ?? bytes
  const traceId = randomBytes(8).toString('hex') as TraceId
  const items = await queue.enqueue(
    {
      ...(holdUntil === undefined ? {} : { holdUntil }),
      traceId,
      tenant: null,
      mailFrom: address(envelope.mailFrom.email),
      mailParams: params(envelope.mailFrom.parameters),
      rcpts: await Promise.all(
        envelope.rcptTo.map(async (r) => {
          const a = address(r.email)
          return { address: a, params: params(r.parameters), destination: await route(a, ctx.signal) }
        }),
      ),
      notes: { jmap: { account: account.id, ...note } },
      origin: {
        session: null,
        txn: null,
        remoteIp: null,
        auth: submitter(ctx),
      },
      dsn: {},
      body: new ReadableStream({
        start(c) {
          c.enqueue(message)
          c.close()
        },
      }),
    },
    ctx.signal,
  )
  return { traceId, queueIds: items.map((i) => i.id) }
}

/** A pending submission whose time has come is final; the queue has it now. */
export const statusOf = (s: StoredObject, now: number): string =>
  s.undoStatus === 'pending' && Date.parse(s.sendAt as string) <= now ? 'final' : (s.undoStatus as string)

/** RFC 8621 §7 `maxDelayedSend`: the longest hold a submission may ask for, in seconds. */
export const MAX_DELAYED_SEND = 30 * 86_400

/** RFC 8621 §7: the server may delete a final submission after a while; without it the type grows with every send. */
export const SUBMISSION_RETENTION_MS = 30 * 86_400_000

/** Stored with a submission, never shown: the queue items a cancel removes. */
export const QUEUE_IDS = '_queueIds'

/**
 * RFC 4865 FUTURERELEASE on the JMAP envelope (RFC 8621 §7): `HOLDFOR` seconds or `HOLDUNTIL` an RFC 3339 time.
 * Undefined for no hold; a SetError when the hold is malformed or longer than `MAX_DELAYED_SEND`.
 */
export function holdUntilOf(params: Record<string, string | null> | null, now: number): number | undefined {
  const upper = Object.fromEntries(Object.entries(params ?? {}).map(([k, v]) => [k.toUpperCase(), v]))
  const holdFor = upper.HOLDFOR
  const holdUntil = upper.HOLDUNTIL
  if (holdFor === undefined && holdUntil === undefined) return undefined
  const at =
    holdFor !== undefined
      ? /^\d{1,9}$/.test(holdFor ?? '')
        ? now + Number(holdFor) * 1000
        : Number.NaN
      : Date.parse(holdUntil ?? '')
  if (Number.isNaN(at) || (holdFor !== undefined && holdUntil !== undefined))
    throw invalidProperties(['envelope'], 'HOLDFOR must be seconds or HOLDUNTIL a date, not both')
  if (at - now > MAX_DELAYED_SEND * 1000)
    throw invalidProperties(['envelope'], `holds are limited to ${MAX_DELAYED_SEND} s`)
  return at > now ? at : undefined
}

const withoutHold = (params: Record<string, string | null> | null) =>
  params === null ? null : Object.fromEntries(Object.entries(params).filter(([k]) => !/^HOLD(FOR|UNTIL)$/i.test(k)))

export interface SubmissionOptions {
  readonly queue: () => QueueStore | undefined
  /** The MTA's body filters; MDNs, which the server writes, do not go through them. */
  readonly filter?: () => SubmissionFilter | undefined
  readonly route: SubmissionRoute
  readonly now: () => number
  readonly shared: SharingContext
  readonly authserv: TrustedAuthserv
  /** The directory's masked addresses: the user sends from its own ones (`maskedSendAs`). */
  readonly masked?: () => MaskedEmailStore | undefined
  /** The keys submissions and MDNs are DKIM-signed with for their From domain; unset, they go unsigned. */
  readonly dkimKeys?: () => DkimKeyStore | undefined
}

export function submissionMethods(resolve: AccountResolver, opts: SubmissionOptions): [string, MethodSpec][] {
  const synced: AccountResolver = async (ctx, id) => {
    const account = await resolve(ctx, id)
    await account.view.sync(ctx.signal)
    return account
  }

  /** Queues one submission; adds the message's recipients to `sent` for the Autosaved address book. */
  async function send(
    account: JmapAccount,
    obj: Readonly<Record<string, unknown>>,
    ctx: MethodContext,
    sent: { name: string | null; email: string }[],
  ): Promise<Record<string, unknown>> {
    const queue = opts.queue()
    if (!queue) throw new SetError('forbiddenToSend', 'no outbound queue is configured')
    const masked = opts.masked?.()
    const identities = await identitiesOf(account, opts.shared, ctx, masked)
    const identity = identities.get(ctx.resolveId(String(obj.identityId)))
    if (!identity) throw invalidProperties(['identityId'], 'no such identity')
    const rec = account.view.emails.get(ctx.resolveId(String(obj.emailId)) as MessageId)
    if (!rec) throw invalidProperties(['emailId'], 'no such email')
    const index = (await indexes(account, [rec], ctx)).get(rec.id) as MessageIndex
    const header = (name: string) =>
      index.jmap.bodyStructure.headers.filter((h) => h.name.toLowerCase() === name).flatMap((h) => asAddresses(h.value))
    const from = header('from')
    const actor = await opts.shared.actor(ctx)
    const principal = ctx.principal.principalId
    const emails = principal
      ? [...ctx.principal.emails, ...(await maskedSendAs({ masked }, principal, ctx.signal))]
      : ctx.principal.emails
    // one rule with SMTP submission; sending on behalf replaces any Sender the client wrote (`withSender`)
    const verdict = await checkSubmission(
      opts.shared.sharing,
      actor,
      emails,
      { mailFrom: null, from: from.map((a) => a.email), sender: null },
      ctx.signal,
    )
    if (!verdict.ok || !verdict.rights.every((r) => usableIn(account, r)))
      throw new SetError('forbiddenFrom', 'From is not an address you may send as')
    if (verdict.addSender === null) {
      const fields = index.jmap.bodyStructure.headers.filter((h) => h.name.toLowerCase() === 'sender').length
      const senders = header('sender')
      // RFC 5322 §3.6: at most one Sender, naming one mailbox the user may send as
      const right =
        senders.length === 1 &&
        fields === 1 &&
        (await submissionRight(opts.shared.sharing, actor, emails, senders[0]?.email ?? '', ctx.signal))
      if (fields > 0 && !(right && usableIn(account, right)))
        throw new SetError('forbiddenFrom', 'Sender is not an address you may send as')
    }
    const sender = verdict.addSender
    let envelope = envelopeArg(obj.envelope)
    if (!envelope) {
      const returnPath = sender ?? header('sender')[0]?.email ?? (from[0] as { email: string }).email
      const rcpts = [...new Set([...header('to'), ...header('cc'), ...header('bcc')].map((a) => a.email))]
      envelope = {
        mailFrom: { email: returnPath, parameters: null },
        rcptTo: rcpts.map((email) => ({ email, parameters: null })),
      }
    }
    const mailFrom = envelope.mailFrom.email
    const fromChecked = from.some((a) => a.email.toLowerCase() === mailFrom.toLowerCase())
    if (!fromChecked && !maySendAs(account, mailFrom) && !maySendAs({ owner: ctx.principal }, mailFrom))
      throw new SetError('forbiddenMailFrom', `cannot send as ${mailFrom}`)
    if (!envelope.rcptTo.length) throw new SetError('noRecipients')
    if (envelope.rcptTo.length > MAX_RECIPIENTS) throw new SetError('tooManyRecipients', `at most ${MAX_RECIPIENTS}`)
    const invalid = envelope.rcptTo.filter((r) => !isMailbox(r.email)).map((r) => r.email)
    if (invalid.length) throw new SetError('invalidRecipients', 'bad recipient address', { invalidRecipients: invalid })
    const stored = withoutBcc(
      new Uint8Array(
        await readAll(await account.store.openPart({ blob: rec.blobId, start: 0, end: rec.size }, ctx.signal)),
      ),
    )
    const outgoing = withOwnAuthResults(sender ? withSender(stored, sender) : stored, opts.authserv.own())
    // the copy in Sent stays as the client stored it: an Email's bytes never change (RFC 8621 §4)
    const filter = opts.filter?.()
    const bytes = filter
      ? await filter
          .filter(
            {
              message: outgoing,
              mailFrom: address(envelope.mailFrom.email),
              rcpts: envelope.rcptTo.map((r) => address(r.email)),
              auth: submitter(ctx),
            },
            ctx.signal,
          )
          .catch((err: Error) => {
            ctx.log.warn(`body filters failed on ${rec.id}: ${err.message}`)
            throw new SetError('forbiddenToSend', 'a message filter failed; try again later')
          })
      : outgoing
    const holdUntil = holdUntilOf(envelope.mailFrom.parameters, opts.now())
    const { traceId, queueIds } = await enqueueMessage(
      queue,
      opts.route,
      account,
      // RFC 4865: the hold is the queue's job; the parameters do not travel on to the next hop
      { ...envelope, mailFrom: { ...envelope.mailFrom, parameters: withoutHold(envelope.mailFrom.parameters) } },
      bytes,
      { emailId: rec.id },
      ctx,
      { holdUntil, keys: opts.dkimKeys?.() },
    )
    ctx.log.info(`queued submission of ${rec.id}`, { trace_id: traceId, rcpts: envelope.rcptTo.length })
    sent.push(...header('to'), ...header('cc'), ...header('bcc'))
    return {
      identityId: identity.id,
      emailId: rec.id,
      threadId: rec.threadId,
      envelope,
      sendAt: utcDate(holdUntil ?? opts.now()),
      undoStatus: holdUntil === undefined ? 'final' : 'pending',
      [QUEUE_IDS]: queueIds,
      deliveryStatus: Object.fromEntries(
        envelope.rcptTo.map((r) => [
          r.email,
          { smtpReply: '250 2.0.0 Queued', delivered: 'queued', displayed: 'unknown' },
        ]),
      ),
      dsnBlobIds: [],
      mdnBlobIds: [],
    }
  }

  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, synced)
    const before = await account.objects('EmailSubmission', ctx.signal)
    const oldState = JmapAccount.state(before)
    checkState(ifInState, oldState)
    const result = new SetResult()
    const createdIds = new Map<string, string>()
    const sent: { name: string | null; email: string }[] = []
    await account.updateObjects(
      'EmailSubmission',
      async (live) => {
        const out = new Map<string, Record<string, unknown> | null>()
        const now = opts.now()
        for (const s of live.values())
          if (statusOf(s, now) !== 'pending' && Date.parse(s.sendAt as string) < now - SUBMISSION_RETENTION_MS)
            out.set(s.id, null)
        for (const [cid, obj] of Object.entries(create))
          await result.each('create', cid, ctx, async () => {
            for (const p of Object.keys(obj))
              if (!['identityId', 'emailId', 'envelope'].includes(p)) throw invalidProperties([p])
            const id = newObjectId('s')
            out.set(id, await send(account, obj, ctx, sent))
            createdIds.set(cid, id)
            const { [QUEUE_IDS]: _q, ...shown } = out.get(id) as Record<string, unknown>
            result.created[cid] = { id, ...shown }
          })
        for (const [rawId, patch] of Object.entries(update))
          await result.each('update', rawId, ctx, async () => {
            const id = ctx.resolveId(rawId)
            const current = live.get(id)
            if (!current) throw new SetError('notFound')
            const bad = Object.keys(patch).filter((p) => p !== 'undoStatus')
            if (bad.length) throw invalidProperties(bad)
            const status = statusOf(current, opts.now())
            if (patch.undoStatus !== status) {
              if (patch.undoStatus !== 'canceled') throw invalidProperties(['undoStatus'])
              if (status !== 'pending') throw new SetError('cannotUnsend', 'the message was already sent')
              const queue = opts.queue()
              const ids = (current[QUEUE_IDS] as string[] | undefined) ?? []
              const removed = await Promise.all(
                ids.map((q) => (queue ? queue.remove(q as QueueId, ctx.signal) : false)),
              )
              if (!removed.every(Boolean)) throw new SetError('cannotUnsend', 'the message left the queue')
              const envelope = current.envelope as Envelope
              out.set(id, {
                ...visible(current),
                undoStatus: 'canceled',
                deliveryStatus: Object.fromEntries(
                  envelope.rcptTo.map((r) => [r.email, { smtpReply: '', delivered: 'no', displayed: 'unknown' }]),
                ),
              })
            }
            result.updated[rawId] = null
          })
        for (const rawId of destroy)
          await result.each('destroy', rawId, ctx, async () => {
            const id = ctx.resolveId(rawId)
            if (!live.has(id)) throw new SetError('notFound')
            out.set(id, null)
            result.destroyed.push(rawId)
          })
        return out
      },
      ctx.signal,
    )
    for (const [cid, id] of createdIds) ctx.createdIds.set(cid, id)
    // after the submission write: object writes of one account are serialised
    if (sent.length && account.isOwn)
      await autosaveRecipients(account, sent, ctx.signal).catch((err) =>
        ctx.log.warn('autosaving recipients failed', err as Error),
      )
    const newState = JmapAccount.state(await account.objects('EmailSubmission', ctx.signal))
    const response = result.toJSON(account.id, oldState, newState)
    // RFC 8621 §7.5: implicit Email/set for the submissions that succeeded
    const succeeded = (ref: string) =>
      ref.startsWith('#')
        ? Object.hasOwn(result.created, ref.slice(1))
        : Object.hasOwn(result.updated, ref) || result.destroyed.includes(ref)
    const emailOf = (ref: string) =>
      (ref.startsWith('#') ? result.created[ref.slice(1)]?.emailId : before.get(ref)?.emailId) as string
    const onUpdate = optObject(args, 'onSuccessUpdateEmail')
    const onDestroy = optStrList(args, 'onSuccessDestroyEmail')
    const emailUpdate: Record<string, unknown> = {}
    for (const [ref, patch] of Object.entries(onUpdate ?? {})) if (succeeded(ref)) emailUpdate[emailOf(ref)] = patch
    const emailDestroy = (onDestroy ?? []).filter(succeeded).map(emailOf)
    if (Object.keys(emailUpdate).length || emailDestroy.length)
      await ctx.invoke('Email/set', {
        accountId: account.id,
        ...(Object.keys(emailUpdate).length ? { update: emailUpdate } : {}),
        ...(emailDestroy.length ? { destroy: emailDestroy } : {}),
      })
    return response
  }

  const getSubmissions = objectGet('EmailSubmission', synced, SUBMISSION_PROPERTIES)

  async function query(args: Args, ctx: MethodContext) {
    const account = await synced(ctx, String(args.accountId))
    const filter = optObject(args, 'filter') ?? {}
    const all = [...(await account.live('EmailSubmission', ctx.signal)).values()]
    const inList = (key: string, v: unknown) => {
      const list = filter[key]
      return list === undefined || (Array.isArray(list) && list.includes(v))
    }
    const ok = (s: StoredObject) =>
      inList('identityIds', s.identityId) &&
      inList('emailIds', s.emailId) &&
      inList('threadIds', s.threadId) &&
      (filter.undoStatus === undefined || filter.undoStatus === statusOf(s, opts.now())) &&
      (filter.before === undefined || (s.sendAt as string) < (filter.before as string)) &&
      (filter.after === undefined || (s.sendAt as string) >= (filter.after as string))
    const sort = (Array.isArray(args.sort) ? args.sort : [{ property: 'sentAt', isAscending: false }]) as {
      property: string
      isAscending?: boolean
    }[]
    const value = (s: StoredObject, p: string) => String(p === 'sentAt' ? s.sendAt : s[p])
    for (const k of sort) {
      if (!isObject(k) || typeof k.property !== 'string') throw new MethodError('invalidArguments', 'bad sort')
      if (!['emailId', 'threadId', 'sentAt'].includes(k.property))
        throw new MethodError('unsupportedSort', `cannot sort by ${k.property}`)
    }
    const ids = all
      .filter(ok)
      .toSorted((a, b) => {
        for (const k of sort) {
          const c = value(a, k.property).localeCompare(value(b, k.property))
          if (c) return k.isAscending === false ? -c : c
        }
        return a.id < b.id ? -1 : 1
      })
      .map((s) => s.id)
    const { position, items } = page(ids, args)
    return {
      accountId: account.id,
      queryState: JmapAccount.state(await account.objects('EmailSubmission', ctx.signal)),
      canCalculateChanges: false,
      position,
      ids: items,
      ...(args.calculateTotal === true ? { total: ids.length } : {}),
    }
  }

  async function queryChanges(args: Args, ctx: MethodContext): Promise<Record<string, unknown>> {
    await resolve(ctx, str(args, 'accountId'))
    throw new MethodError('cannotCalculateChanges', 'EmailSubmission/queryChanges is not supported; query again')
  }

  return [
    [
      'EmailSubmission/get',
      {
        capability: CAP.submission,
        handler: async (args, ctx) => {
          const r = await getSubmissions(args, ctx)
          const now = opts.now()
          for (const o of r.list as Record<string, unknown>[]) {
            delete o[QUEUE_IDS]
            if (o.undoStatus === 'pending') o.undoStatus = statusOf(o as StoredObject, now)
          }
          return r
        },
      },
    ],
    ['EmailSubmission/changes', { capability: CAP.submission, handler: objectChanges('EmailSubmission', synced) }],
    ['EmailSubmission/query', { capability: CAP.submission, handler: query }],
    ['EmailSubmission/queryChanges', { capability: CAP.submission, handler: queryChanges }],
    ['EmailSubmission/set', { capability: CAP.submission, handler: set }],
  ]
}
