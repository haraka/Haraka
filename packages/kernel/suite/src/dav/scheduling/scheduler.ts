import { randomBytes, randomUUID } from 'node:crypto'
import type { DirectoryBackend } from '#auth'
import { createMemoryKv } from 'haraka/ban'
import { createServiceRef } from 'haraka/core'
import type {
  AccountId,
  Cancellable,
  DomainName,
  HookKernel,
  KeyValueStore,
  Logger,
  PrincipalId,
  Services,
  TenantId,
  TraceId,
} from 'haraka/core'
import {
  type Collection,
  type GroupwareOrigin,
  type GroupwareParser,
  type GroupwareService,
  type GroupwareStore,
  icalendarCodec,
  type ImipHooks,
  type ImipInboundResult,
  type ImipOutbound,
  type ImipRecipientResult,
  type ImipService,
  type ItipMessage,
  type JCal,
  type ParsedCalendar,
  type ParsedItip,
  type ScheduleTag,
  type StoredObject,
} from '#groupware'
import { loadCatalogs, type Locale, matchLocale } from 'haraka/i18n'
import { type DkimKeyStore, envelopeAddress, signMessage } from 'haraka/outbound'
import type { QueueStore } from 'haraka/queue'
import type { DavConfig } from '../config.ts'
import { BOOKING_PROPERTY } from '../../booking/calendar.ts'
import { languageOfRef } from '../../i18n-server.ts'
import { binaryPart, buildMail, textPart } from '../../mail-builder.ts'
import { imipTexts } from './imip.i18n.ts'
import { applyCancel, applyReply, applyRequest, calAddress, organizerOf, sequenceOf, uidOf } from './itip.ts'

/** An iTIP message changed a user's calendar: JMAP records a CalendarEventNotification (draft-35 §7). */
export interface ItipApplied {
  readonly account: AccountId
  readonly type: 'created' | 'updated' | 'destroyed'
  readonly object: StoredObject
  readonly message: ItipMessage
}

/** Told when an iTIP message changed a calendar; JMAP provides it to record CalendarEventNotifications. */
export const itipAppliedRef =
  createServiceRef<(applied: ItipApplied, signal?: Cancellable) => Promise<void>>('dav.itipApplied')

export interface SchedulerOptions {
  readonly groupware: () => GroupwareService
  readonly directory: () => DirectoryBackend | undefined
  readonly queue: () => QueueStore | undefined
  readonly dkimKeys?: () => DkimKeyStore | undefined
  readonly parser: GroupwareParser
  readonly config: () => DavConfig
  readonly log: Logger
  /** This server's name, for Message-IDs. */
  readonly me: string
  readonly kernel?: HookKernel<ImipHooks>
  /** Counts external iMIP per account (`kvServiceRef`). */
  readonly kv?: () => KeyValueStore | undefined
  /** The language of text written for an account's owner (`languageOfRef`'s `forAccount`); `en` without it. */
  readonly language?: (account: AccountId, signal?: Cancellable) => Promise<Locale>
  readonly onApplied?: (applied: ItipApplied, signal?: Cancellable) => Promise<void>
  readonly now?: () => number
}

export interface Scheduler extends ImipService {
  /** The `ItipMessage` of parsed iTIP data sent or received as `from`. */
  message(parsed: ParsedItip, from: string): ItipMessage
  /** The account of this server a cal-address belongs to (optionally scoped to a tenant), or null. */
  localAccount(address: string, signal?: Cancellable, tenant?: TenantId | null): Promise<AccountId | null>
}

const CALENDAR_TYPE = 'text/calendar; charset=utf-8'

/**
 * Attendees one scheduled event may grow to, and one free-busy request may ask about: JMAP's submission limit, so
 * calendar invitations are no way around it.
 */
export const MAX_EVENT_ATTENDEES = 100

/** External iMIP recipients per account in any hour: a calendar is no bulk mailer. */
export const MAX_EXTERNAL_PER_HOUR = 500
const HOUR = 3_600_000

export const newScheduleTag = (): ScheduleTag => `S${randomBytes(12).toString('base64url')}` as ScheduleTag

/** The scheduler's `language` seam from the services: the owner's language, `en` where no language service runs. */
export const languageFromServices =
  (services: Pick<Services, 'find'>): NonNullable<SchedulerOptions['language']> =>
  async (account, signal) =>
    (await services.find(languageOfRef)?.forAccount(account, signal)) ?? 'en'

const SUBJECT = {
  REQUEST: 'subject.request',
  CANCEL: 'subject.cancel',
  REPLY: 'subject.reply',
  REFRESH: 'subject.refresh',
  COUNTER: 'subject.counter',
  DECLINECOUNTER: 'subject.declinecounter',
} as const

/**
 * The language a booking event names in its `harakamail.com:booking` JSPROP (the vendor property as JSON), or null:
 * a booking's visitor gets the language the booking was made in.
 */
export function bookingLanguage(ical: JCal): Locale | null {
  for (const component of ical[2])
    for (const [name, params, , value] of component[1]) {
      if (name !== 'jsprop' || params.jsptr !== BOOKING_PROPERTY) continue
      let mark: unknown
      try {
        mark = JSON.parse(String(value))
      } catch {
        return null
      }
      return matchLocale((mark as { language?: string } | null)?.language) ?? null
    }
  return null
}

/** RFC 6047 §2: a multipart/alternative mail with a text summary and the iTIP part, `method` on its Content-Type. */
export function imipMail(o: {
  from: string
  /** RFC 5322 §3.6.2: a delegate sending for `from`. */
  sender?: string
  to: string
  method: string
  summary: string
  ical: Uint8Array
  messageId: string
  date: number
  /** The text's language; its `imip-mail` catalog must be loaded. No `Content-Language` without it. */
  language?: Locale
}): Uint8Array {
  const { t } = imipTexts.in(o.language ?? 'en')
  const key = SUBJECT[o.method as keyof typeof SUBJECT]
  const subject = key ? t(key, { summary: o.summary }) : t('subject.other', { method: o.method, summary: o.summary })
  return buildMail({
    from: o.from,
    ...(o.sender && { sender: o.sender }),
    to: o.to,
    subject,
    now: o.date,
    messageId: o.messageId,
    ...(o.language && { language: o.language }),
    multipart: {
      subtype: 'alternative',
      parts: [
        textPart(`${subject}\r\n`, { encoding: 'base64' }),
        binaryPart([`Content-Type: text/calendar; charset=utf-8; method=${o.method}`], o.ical),
      ],
    },
  })
}

const mailtoOf = (address: string) => (address.startsWith('mailto:') ? address.slice(7) : null)

const summaryOf = (ical: JCal): string | null => {
  for (const c of ical[2]) {
    const s = c[1].find((p) => p[0] === 'summary')
    if (s) return String(s[3])
  }
  return null
}

/** The organizer's (or a participant's) stored copy of a UID, outside the scheduling inbox. */
async function findByUid(store: GroupwareStore, uid: string, signal?: Cancellable): Promise<StoredObject | null> {
  for await (const page of store.query(
    { kind: 'calendar', collections: null, uid },
    { data: true, parsed: true },
    signal,
  ))
    for (const o of page) return o
  return null
}

/** The default calendar: one always exists (the last calendar cannot be deleted; deleting the default moves the role). */
async function defaultCalendar(store: GroupwareStore, signal?: Cancellable): Promise<Collection> {
  return (await store.collections('calendar', signal)).find((c) => c.role === 'default') as Collection
}

/**
 * The `ItipMessage` of parsed iTIP data (RFC 5546 §3): `from` is the replying ATTENDEE of a REPLY, REFRESH or COUNTER
 * and the ORGANIZER otherwise; `fallback` when the data names neither.
 */
export function itipMessage(parsed: ParsedItip, fallback: string): ItipMessage {
  const organizer = organizerOf(parsed.ical)
  const comps = parsed.ical[2].filter((c) => c[0] !== 'vtimezone')
  const rids = comps.map((c) => {
    const r = c[1].find((p) => p[0] === 'recurrence-id')
    return r ? String(r[3]).slice(0, 19) : null
  })
  const fromAttendee = ['REPLY', 'REFRESH', 'COUNTER'].includes(parsed.method)
  const attendee = comps.flatMap((c) => c[1]).find((p) => p[0] === 'attendee')
  const sender = fromAttendee ? attendee?.[3] : organizer?.address
  const comment = comps.flatMap((c) => c[1]).find((p) => p[0] === 'comment')
  return {
    method: parsed.method,
    uid: uidOf(parsed.ical),
    sequence: sequenceOf(parsed.ical),
    recurrenceIds: rids.length ? rids : [null],
    organizer: organizer?.address ?? '',
    from: calAddress(sender ?? fallback),
    parsed,
    comment: comment ? String(comment[3]) : null,
  }
}

/**
 * The scheduling service (RFC 6638, RFC 6047): iTIP between accounts of this server goes straight into the
 * recipient's calendar and scheduling inbox; other recipients get an iMIP mail through the outbound queue, DKIM-signed
 * with the From domain's keys. Incoming iMIP is applied by `receive` per `dav.ini [scheduling]`.
 */
export function createScheduler(opts: SchedulerOptions): Scheduler {
  const now = opts.now ?? Date.now
  const origin = (via: GroupwareOrigin['via'], calendarAddress?: string): GroupwareOrigin => ({
    via,
    session: null,
    principal: null,
    ...(calendarAddress && { calendarAddress }),
  })

  const window = () => {
    const t = now()
    const c = opts.config()
    return { start: t - c.index.past, end: t + c.index.future }
  }

  const calendarOf = (ical: JCal, name: string): { bytes: Uint8Array; parsed: ParsedCalendar } => {
    const bytes = icalendarCodec.serialize(ical)
    return { bytes, parsed: opts.parser.parseObject('calendar', bytes, name, { window: window() }) }
  }

  /** Files the iTIP message in the account's scheduling inbox (RFC 6638 §4.1) for clients that process it. */
  async function deposit(store: GroupwareStore, msg: ItipMessage, signal?: Cancellable): Promise<string> {
    // every account has its inbox, and it cannot be deleted
    const inbox = (await store.collections('calendar', signal)).find((c) => c.role === 'inbox') as Collection
    const name = `${randomUUID()}.ics`
    const bytes = icalendarCodec.serialize(msg.parsed.ical)
    const parsed: ParsedCalendar = { kind: 'calendar', ...msg.parsed }
    await store.put(
      inbox.id,
      name,
      bytes,
      parsed,
      { precondition: { type: 'absent' }, contentType: CALENDAR_TYPE, origin: origin('imip', msg.from) },
      signal,
    )
    return name
  }

  async function notify(
    account: AccountId,
    type: ItipApplied['type'],
    object: StoredObject,
    msg: ItipMessage,
    signal?: Cancellable,
  ) {
    try {
      await opts.onApplied?.({ account, type, object, message: msg }, signal)
    } catch (err) {
      opts.log.warn(`calendar notification for ${account} failed: ${(err as Error).message}`)
    }
  }

  /**
   * Applies an iTIP message to `account`'s calendars: REPLY to the organizer's copy, REQUEST/CANCEL to the attendee's.
   * A REQUEST for an event the account does not have yet is added when `create` says so, else only deposited.
   */
  async function apply(
    account: AccountId,
    msg: ItipMessage,
    create: boolean,
    via: GroupwareOrigin['via'],
    signal?: Cancellable,
  ): Promise<ImipInboundResult> {
    const store = await opts.groupware().open(account, signal)
    const existing = await findByUid(store, msg.uid, signal)
    const write = async (
      collection: Collection['id'],
      name: string,
      ical: JCal,
      scheduleTag: ScheduleTag | null | undefined,
      precondition: StoredObject | null,
    ) => {
      const { bytes, parsed } = calendarOf(ical, name)
      return store.put(
        collection,
        name,
        bytes,
        parsed,
        {
          precondition: precondition ? { type: 'match', etag: precondition.etag } : { type: 'absent' },
          contentType: CALENDAR_TYPE,
          origin: origin(via, msg.from),
          ...(scheduleTag !== undefined && { scheduleTag }),
        },
        signal,
      )
    }
    const current = existing?.parsed as ParsedCalendar | undefined
    switch (msg.method) {
      case 'REPLY': {
        if (!existing || !current) return { outcome: 'ignored', reason: 'no-match' }
        if (organizerOf(current.ical)?.address !== msg.organizer) return { outcome: 'ignored', reason: 'no-match' }
        const updated = applyReply(current.ical, msg.parsed.ical, msg.from)
        if (!updated) return { outcome: 'ignored', reason: 'not-participant' }
        // RFC 6638 §3.2.10: an attendee's PARTSTAT change keeps the organizer's Schedule-Tag
        const r = await write(existing.collection, existing.name, updated, existing.scheduleTag, existing)
        await deposit(store, msg, signal)
        const [object] = await store.getById([r.id], { parsed: true }, signal)
        if (object) await notify(account, 'updated', object, msg, signal)
        return { outcome: 'applied', collection: existing.collection, id: r.id, name: existing.name }
      }
      case 'REQUEST':
      case 'CANCEL': {
        if (existing && current) {
          if (organizerOf(current.ical)?.address !== msg.from) return { outcome: 'ignored', reason: 'not-participant' }
          if (msg.sequence < sequenceOf(current.ical)) return { outcome: 'ignored', reason: 'stale' }
          const me = organizerAttendee(current.ical, msg)
          const ical =
            msg.method === 'CANCEL' ? applyCancel(current.ical) : applyRequest(current.ical, msg.parsed.ical, me)
          const r = await write(existing.collection, existing.name, ical, newScheduleTag(), existing)
          await deposit(store, msg, signal)
          const [object] = await store.getById([r.id], { parsed: true }, signal)
          if (object) await notify(account, 'updated', object, msg, signal)
          return { outcome: 'applied', collection: existing.collection, id: r.id, name: existing.name }
        }
        if (msg.method === 'CANCEL') return { outcome: 'ignored', reason: 'no-match' }
        if (!create) {
          return { outcome: 'pending', name: await deposit(store, msg, signal) }
        }
        const calendar = await defaultCalendar(store, signal)
        const name = `${randomUUID()}.ics`
        const r = await write(calendar.id, name, applyRequest(null, msg.parsed.ical, ''), newScheduleTag(), null)
        await deposit(store, msg, signal)
        const [object] = await store.getById([r.id], { parsed: true }, signal)
        if (object) await notify(account, 'created', object, msg, signal)
        return { outcome: 'applied', collection: calendar.id, id: r.id, name }
      }
      default:
        return { outcome: 'ignored', reason: 'unsupported-method' }
    }
  }

  /** The attendee address in a copy that a REQUEST concerns: the one the message was meant for is not known, any match. */
  const organizerAttendee = (ical: JCal, msg: ItipMessage): string => {
    const attendees = ical[2].flatMap((c) => c[1]).filter((p) => p[0] === 'attendee')
    const inRequest = new Set(
      msg.parsed.ical[2]
        .flatMap((c) => c[1])
        .filter((p) => p[0] === 'attendee')
        .map((p) => calAddress(p[3])),
    )
    return calAddress(attendees.find((a) => inRequest.has(calAddress(a[3])))?.[3])
  }

  let own: KeyValueStore | undefined
  /** The shared KV store, so every process and a restart count the same sends; one of this process's without it. */
  const kv = (): KeyValueStore => {
    const shared = opts.kv?.()
    if (shared) return shared
    own ??= createMemoryKv({ now, monotonic: () => performance.now() })
    return own
  }
  const counted = (account: AccountId, hour: number) => `imip:external:${account}:${hour}`

  /**
   * When one external recipient may be sent: now (0), a later time for a CANCEL, which must still go out, or null
   * when the last hour is spent. The hour slides: a clock hour's count plus the previous one's, weighted by how much
   * of it the hour still covers. Held CANCELs count in the hour they go out in.
   */
  async function slot(account: AccountId, cancel: boolean, from: { hour: number }, signal?: Cancellable) {
    const t = now()
    const current = Math.floor(t / HOUR)
    for (let hour = Math.max(current, from.hour); ; hour++) {
      const key = counted(account, hour)
      // kept while it is the previous hour of the next
      const n = await kv().incr(key, 1, Math.ceil(((hour + 2) * HOUR - t) / 1000), signal)
      const prev = Number((await kv().get(counted(account, hour - 1), signal)) ?? 0)
      // the earliest share of this hour after which n + prev × (1 - share) fits
      const share = n > MAX_EXTERNAL_PER_HOUR ? 1 : prev ? Math.max(0, 1 - (MAX_EXTERNAL_PER_HOUR - n) / prev) : 0
      const at = Math.max(t, hour * HOUR + Math.ceil(share * HOUR))
      if (at < (hour + 1) * HOUR && (at <= t || cancel)) return at <= t ? 0 : at
      await kv().incr(key, -1, undefined, signal)
      if (!cancel) return null
      from.hour = hour + 1
    }
  }

  /** What one `send` held back, logged once for it; `hour` is the first hour a held CANCEL may still fit in. */
  interface Limited {
    refused: number
    held: number
    until: number
    hour: number
  }

  async function sendMail(
    outbound: ImipOutbound,
    recipient: string,
    limited: Limited,
    signal?: Cancellable,
  ): Promise<ImipRecipientResult> {
    const to = mailtoOf(recipient)
    const queue = opts.queue()
    if (!to?.includes('@')) return { calendarAddress: recipient, status: '3.7' }
    if (!queue || !opts.config().scheduling.imip) return { calendarAddress: recipient, status: '5.3' }
    const holdUntil = await slot(outbound.account, outbound.message.method === 'CANCEL', limited, signal)
    if (holdUntil === null) {
      limited.refused++
      return { calendarAddress: recipient, status: '5.3' }
    }
    if (holdUntil) {
      limited.held++
      limited.until = holdUntil
    }
    const fromDomain = outbound.from.slice(outbound.from.lastIndexOf('@') + 1).toLowerCase()
    const ical = outbound.message.parsed.ical
    const language = bookingLanguage(ical) ?? (await opts.language?.(outbound.account, signal)) ?? 'en'
    await loadCatalogs(language, [imipTexts.name])
    let mail = imipMail({
      from: outbound.from,
      ...((await senderOf(outbound, signal)) ?? {}),
      to,
      method: outbound.message.method,
      summary: summaryOf(ical) ?? imipTexts.in(language).t('summary.untitled'),
      ical: icalendarCodec.serialize(ical),
      messageId: `<${randomUUID()}@${opts.me}>`,
      date: now(),
      language,
    })
    const keys = await opts.dkimKeys?.()?.keys(fromDomain, signal)
    if (keys?.length) {
      const sigs = signMessage(mail, keys)
      mail = Buffer.concat([Buffer.from(sigs.map((s) => `DKIM-Signature:${s}\r\n`).join('')), mail])
    }
    const rcpt = envelopeAddress(to)
    const [item] = await queue.enqueue(
      {
        traceId: randomBytes(16).toString('hex') as TraceId,
        tenant: null,
        mailFrom: envelopeAddress(outbound.from),
        mailParams: {},
        rcpts: [
          {
            address: rcpt,
            params: {},
            destination: { class: 'remote', domain: rcpt.host as string, transport: 'smtp', relay: null },
          },
        ],
        notes: { imip: { account: outbound.account, method: outbound.message.method, uid: outbound.message.uid } },
        origin: {
          session: null,
          txn: null,
          remoteIp: null,
          auth: {
            principal: (outbound.principal ?? outbound.account) as PrincipalId,
            account: outbound.account,
            username: outbound.from,
            authzid: null,
            mechanism: 'imip',
            credential: 'token',
            tenant: null,
            domain: fromDomain as DomainName,
          },
        },
        dsn: {},
        ...(holdUntil && { holdUntil }),
        body: new ReadableStream({
          start(c) {
            c.enqueue(mail)
            c.close()
          },
        }),
      },
      signal,
    )
    return { calendarAddress: recipient, status: holdUntil ? '1.0' : '1.1', ...(item && { queueId: item.id }) }
  }

  /** A principal other than the account's owner sends as its delegate: Sender is its own address. */
  async function senderOf(outbound: ImipOutbound, signal?: Cancellable): Promise<{ sender: string } | null> {
    if (outbound.principal === null) return null
    const actor = await opts.directory()?.principal(outbound.principal, signal)
    if (!actor || actor.account === outbound.account || !actor.emails[0]) return null
    return { sender: actor.emails[0] }
  }

  async function localAccount(
    address: string,
    signal?: Cancellable,
    tenant?: TenantId | null,
  ): Promise<AccountId | null> {
    const email = mailtoOf(calAddress(address))
    const resolved = email ? await opts.directory()?.resolveAddress(email, signal) : undefined
    if (resolved?.type !== 'principal' || resolved.principal.account === null) return null
    if (tenant !== undefined && (resolved.principal.tenant ?? null) !== tenant) return null
    return resolved.principal.account as AccountId
  }

  async function senderTenant(outbound: ImipOutbound, signal?: Cancellable): Promise<TenantId | null | undefined> {
    const dir = opts.directory()
    if (!dir) return undefined
    if (outbound.principal !== null) {
      const p = await dir.principal(outbound.principal, signal)
      if (p) return p.tenant
    }
    const r = await dir.resolveAddress(outbound.from, signal)
    return r.type === 'principal' ? r.principal.tenant : undefined
  }

  async function sendOne(
    outbound: ImipOutbound,
    recipient: string,
    tenant: TenantId | null | undefined,
    limited: Limited,
    signal?: Cancellable,
  ): Promise<ImipRecipientResult> {
    const account = await localAccount(recipient, signal, tenant)
    if (account !== null) {
      if (account === outbound.account) return { calendarAddress: recipient, status: '2.0' }
      const r = await apply(account, outbound.message, true, outbound.origin.via, signal)
      return { calendarAddress: recipient, status: r.outcome === 'ignored' ? '5.1' : '1.2' }
    }
    return sendMail(outbound, recipient, limited, signal)
  }

  const event = (account: AccountId, direction: 'outbound' | 'inbound', o: GroupwareOrigin) => ({
    account,
    direction,
    origin: o,
  })

  return {
    message: itipMessage,
    localAccount,
    async send(outbound, signal) {
      let out = outbound
      if (opts.kernel) {
        const t = await opts.kernel.transform(
          'imip_send',
          event(outbound.account, 'outbound', outbound.origin),
          outbound,
        )
        if (t.decision?.action === 'discard')
          return outbound.to.map((c) => ({ calendarAddress: c, status: '5.3' as const }))
        if (t.decision?.action === 'reject') throw new Error('imip_send rejected the message')
        out = t.value
      }
      const tenant = await senderTenant(out, signal)
      const results: ImipRecipientResult[] = []
      const limited: Limited = { refused: 0, held: 0, until: 0, hour: 0 }
      for (const recipient of out.to) {
        try {
          results.push(await sendOne(out, calAddress(recipient), tenant, limited, signal))
        } catch (err) {
          if (signal?.aborted) throw err
          opts.log.warn(`iTIP ${out.message.method} to ${recipient} failed: ${(err as Error).message}`)
          results.push({ calendarAddress: calAddress(recipient), status: '5.1' })
        }
      }
      const what = `iTIP ${out.message.method} ${out.message.uid} for ${out.account}`
      if (limited.refused)
        opts.log.warn(`${what}: ${limited.refused} recipients over the hourly limit of ${MAX_EXTERNAL_PER_HOUR}`)
      if (limited.held)
        opts.log.info(
          `${what}: ${limited.held} recipients held, the last until ${new Date(limited.until).toISOString()}`,
        )
      opts.kernel?.observe('imip_sent', event(out.account, 'outbound', out.origin), out, results)
      return results
    },
    async receive(inbound, signal) {
      const o = origin('imip', inbound.message.from)
      const policy = opts.config().scheduling
      let result: ImipInboundResult
      try {
        const decided = opts.kernel
          ? (await opts.kernel.decide('imip_receive', event(inbound.account, 'inbound', o), inbound)).decision?.action
          : undefined
        if (decided === 'discard') result = { outcome: 'ignored', reason: 'policy' }
        else if (policy.inbound === 'off' && decided !== 'accept') result = { outcome: 'ignored', reason: 'disabled' }
        else if (policy.require_aligned && !inbound.sender.aligned && decided !== 'accept')
          result = { outcome: 'ignored', reason: 'not-aligned' }
        else
          result = await apply(
            inbound.account,
            inbound.message,
            policy.inbound === 'all' || decided === 'accept',
            'imip',
            signal,
          )
      } catch (err) {
        if (signal?.aborted) throw err
        opts.log.warn(`iMIP ${inbound.message.method} for ${inbound.account} failed: ${(err as Error).message}`)
        result = { outcome: 'ignored', reason: 'invalid' }
      }
      opts.kernel?.observe('imip_received', event(inbound.account, 'inbound', o), inbound, result)
      return result
    },
  }
}
