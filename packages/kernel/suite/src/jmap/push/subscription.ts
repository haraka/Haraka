import { randomBytes } from 'node:crypto'
import type { BlockList } from 'node:net'
import type { AccountId, Logger } from 'haraka/core'
import { loadCatalogs, type Locale } from 'haraka/i18n'
import type { CalendarAlert } from '#groupware'
import type { LookupAll } from 'haraka/core/public-net'
import { type Args, isObject, optStrList } from '../args.ts'
import type { Due } from '../calendars/alerts.ts'
import { JmapAccount, newObjectId, type StoredObject } from '../account.ts'
import type { MethodContext, MethodSpec } from '../dispatch.ts'
import { invalidProperties, MethodError, SetError } from '../errors.ts'
import { visible } from '../objects.ts'
import { CAP } from '../protocol.ts'
import { applyPatch, checkState, pick, SetResult } from '../standard.ts'
import { alertNotice } from './alert-notice.ts'
import { alertText } from './alert-notice.i18n.ts'
import { fromBase64url } from './base64url.ts'
import { checkP256Point } from './ece.ts'
import type { JmapPrincipal } from '../protocol.ts'
import type { Changed } from './hub.ts'
import type { VapidKeys } from './vapid.ts'
import { type PushTarget, sendPush } from './webpush.ts'

/** RFC 8620 §7.2: `url` and `keys` are write-only; `expectedCode` never leaves the server. */
export const PUSH_PROPERTIES = ['id', 'deviceClientId', 'verificationCode', 'expires', 'types']

const TYPE = 'PushSubscription'
/** The subscription type that asks for calendar alerts: not a state type, so the hub never moves it. */
const ALERT_TYPE = 'CalendarAlert'
/** Default per-account cap on live PushSubscriptions to prevent outbound HTTP push amplification. */
export const DEFAULT_MAX_PUSH_SUBSCRIPTIONS = 20
/** Subscriptions an account may create per hour: each create sends a verification to a URL the client chose. */
export const MAX_SUBSCRIPTIONS_PER_HOUR = 3 * DEFAULT_MAX_PUSH_SUBSCRIPTIONS
const HOUR_MS = 3_600_000
/** setTimeout's longest delay; a later expiry re-arms on the way. */
const MAX_TIMER_MS = 2 ** 31 - 1

export interface WebPushOptions {
  /** Pushes every account of the user's session, following its access (the server's channels do the same). */
  readonly subscribe: (user: JmapPrincipal, send: (changed: Changed) => void) => Promise<() => void>
  readonly log: Logger
  readonly vapid?: VapidKeys & { readonly subject: string }
  readonly maxAgeMs: number
  readonly allowHttp: boolean
  readonly now: () => number
  /** Calendar alerts as notifications; without it none are pushed. */
  readonly alerts?: {
    /** Calls `emit` for each alert the user's calendars fire (own account and subscribed shared calendars). */
    readonly watch: (user: JmapPrincipal, emit: (alert: CalendarAlert, due: Due) => void) => Promise<() => void>
    /** True for the first caller of a key: an alert reaches the subscriptions once however many nodes or restarts. */
    readonly claim: (key: string) => Promise<boolean>
  }
  /** The language of the user's calendar alerts (their setting, their domain's, the server's); without it `en`. */
  readonly language?: (user: JmapPrincipal) => Promise<Locale>
  /** Maximum live subscriptions per account (default 20). */
  readonly maxSubscriptions?: number
  /** Seam for the push service HTTP call; default: public addresses and `allow` only. */
  readonly fetch?: typeof fetch
  readonly allow?: BlockList
  readonly lookup?: LookupAll
}

/** RFC 8291 §4: one aes128gcm record of 4096 octets holds the payload, a delimiter octet and a 16-octet tag. */
const MAX_PUSH_PAYLOAD = 4096 - 1 - 16

/** The `changed` maps to push: all in one StateChange when it fits a record, else one per account. */
export function stateChanges(changed: Changed): Changed[] {
  const size = Buffer.byteLength(JSON.stringify({ '@type': 'StateChange', changed }))
  return size < MAX_PUSH_PAYLOAD ? [changed] : Object.entries(changed).map(([id, states]) => ({ [id]: states }))
}

const wantsAlerts = (types: ReadonlySet<string> | null) => types === null || types.has(ALERT_TYPE)

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

function validKeys(v: unknown): { p256dh: string; auth: string } | null {
  if (v === undefined || v === null) return null
  if (!isObject(v) || typeof v.p256dh !== 'string' || typeof v.auth !== 'string') throw invalidProperties(['keys'])
  try {
    const p256dh = fromBase64url(v.p256dh)
    const auth = fromBase64url(v.auth)
    checkP256Point(p256dh, 'p256dh')
    if (auth.length !== 16) throw new Error('size')
  } catch {
    throw invalidProperties(['keys'], 'p256dh must be a valid uncompressed P-256 point and auth 16 octets, base64url')
  }
  return { p256dh: v.p256dh, auth: v.auth }
}

/**
 * RFC 8620 §7.2 PushSubscription with RFC 8030 delivery: verification on create, then a StateChange for every
 * change of a subscribed type while the subscription is verified and unexpired. Subscriptions live in the owner's
 * account metadata; a gone (404/410) endpoint destroys its subscription.
 */
export class WebPush {
  readonly #opts: WebPushOptions
  readonly #active = new Map<AccountId, () => void>()
  readonly #alerting = new Map<AccountId, () => void>()
  readonly #queued = new Map<AccountId, Promise<void>>()
  readonly #expiry = new Map<AccountId, NodeJS.Timeout>()
  /** Creation times within the last hour, per account. */
  readonly #created = new Map<AccountId, number[]>()

  constructor(opts: WebPushOptions) {
    this.#opts = opts
  }

  async #send(target: PushTarget, body: unknown) {
    return sendPush(target, JSON.stringify(body), {
      ...(this.#opts.vapid ? { vapid: this.#opts.vapid } : {}),
      ...(this.#opts.fetch ? { fetch: this.#opts.fetch } : {}),
      ...(this.#opts.allow ? { allow: this.#opts.allow } : {}),
      ...(this.#opts.lookup ? { lookup: this.#opts.lookup } : {}),
      now: this.#opts.now,
    })
  }

  #target(s: StoredObject): PushTarget {
    return { url: s.url as string, ...(s.keys ? { keys: s.keys as { p256dh: string; auth: string } } : {}) }
  }

  /**
   * Starts or stops the account's hub listener and alert watch to match its verified subscriptions. Refreshes of one
   * account run one after another, so a caller that awaits one sees the listener in place.
   */
  refresh(account: JmapAccount): Promise<void> {
    const run = (this.#queued.get(account.id) ?? Promise.resolve()).then(() => this.#refresh(account))
    const tail = run.catch(() => {})
    this.#queued.set(account.id, tail)
    void tail.then(() => {
      if (this.#queued.get(account.id) === tail) this.#queued.delete(account.id)
    })
    return run
  }

  async #refresh(account: JmapAccount): Promise<void> {
    const live = await this.#live(account)
    const running = this.#active.get(account.id)
    clearTimeout(this.#expiry.get(account.id))
    this.#expiry.delete(account.id)
    this.#alertWatch(
      account,
      live.some((s) => wantsAlerts(s.types === null ? null : new Set(s.types as string[]))),
    )
    if (!live.length) {
      running?.()
      this.#active.delete(account.id)
      return
    }
    // the listener (and the account it keeps open) stops when the last subscription expires
    const next = Math.min(...live.map((s) => Date.parse(s.expires as string)))
    const timer = setTimeout(
      () => this.refresh(account).catch((err) => this.#opts.log.warn('web push refresh failed', err as Error)),
      Math.min(next - this.#opts.now(), MAX_TIMER_MS),
    )
    timer.unref()
    this.#expiry.set(account.id, timer)
    if (running) return
    this.#active.set(account.id, () => {})
    const stop = await this.#opts.subscribe(account.access?.principal ?? account.owner, (changed) => {
      this.#deliver(account, changed).catch((err) => this.#opts.log.warn('web push failed', err as Error))
    })
    this.#active.set(account.id, stop)
  }

  async #live(account: JmapAccount): Promise<StoredObject[]> {
    return [...(await account.live(TYPE)).values()].filter(
      (s) => s.verificationCode === s.expectedCode && Date.parse(s.expires as string) > this.#opts.now(),
    )
  }

  #alertWatch(account: JmapAccount, wanted: boolean): void {
    const alerts = this.#opts.alerts
    const running = this.#alerting.get(account.id)
    if (!alerts || wanted === (running !== undefined)) return
    if (!wanted) {
      running?.()
      this.#alerting.delete(account.id)
      return
    }
    // set before the watch is awaited: a refresh meanwhile sees it running
    const placeholder = () => {}
    this.#alerting.set(account.id, placeholder)
    const user = account.access?.principal ?? account.owner
    alerts
      .watch(user, (alert, due) => {
        this.#pushAlert(account, user, alert, due).catch((err) =>
          this.#opts.log.warn('calendar alert push failed', err as Error),
        )
      })
      .then(
        (stop) => {
          if (this.#alerting.get(account.id) === placeholder) this.#alerting.set(account.id, stop)
          else stop()
        },
        (err) => {
          if (this.#alerting.get(account.id) === placeholder) this.#alerting.delete(account.id)
          this.#opts.log.warn('calendar alert watch failed', err as Error)
        },
      )
  }

  /** One notification per alert to each endpoint that asked for alerts, unless the user does not want this one. */
  async #pushAlert(account: JmapAccount, user: JmapPrincipal, alert: CalendarAlert, due: Due): Promise<void> {
    // a failed lookup of the language must not cost the alert
    const locale = (await this.#opts.language?.(user).catch(() => undefined)) ?? 'en'
    await loadCatalogs(locale, [alertText.name])
    const notice = alertNotice(alert, due, user, locale)
    if (!notice) return
    const key = `calendar-alert:${user.username}:${alert.accountId}:${alert.calendarEventId}:${alert.alertId}:${alert.recurrenceId ?? ''}:${due.at}`
    if (!(await (this.#opts.alerts as NonNullable<WebPushOptions['alerts']>).claim(key))) return
    await this.#fanOut(account, (types) => (wantsAlerts(types) ? [notice] : []))
  }

  async #deliver(account: JmapAccount, changed: Changed) {
    await this.#fanOut(account, (types) => {
      const filtered: Changed = {}
      for (const [id, states] of Object.entries(changed)) {
        const kept = Object.fromEntries(Object.entries(states).filter(([t]) => types === null || types.has(t)))
        if (Object.keys(kept).length) filtered[id] = kept
      }
      return Object.keys(filtered).length
        ? stateChanges(filtered).map((part) => ({ '@type': 'StateChange', changed: part }))
        : []
    })
  }

  /**
   * Sends each endpoint the messages `messages` makes for the types its subscriptions ask for (null: all). A browser
   * registration (its endpoint) gets one push per message however many subscriptions name it; one endpoint's failure
   * does not keep the others from theirs, and a gone endpoint loses its subscriptions.
   */
  async #fanOut(account: JmapAccount, messages: (types: ReadonlySet<string> | null) => unknown[]) {
    const gone = new Set<string>()
    for (const [url, shared] of Map.groupBy(await this.#live(account), (s) => s.url as string)) {
      const types = shared.some((s) => s.types === null) ? null : new Set(shared.flatMap((s) => s.types as string[]))
      const out = messages(types)
      if (!out.length) continue
      const newest = shared.reduce((a, b) => (b.createdAt > a.createdAt ? b : a))
      try {
        for (const message of out) {
          const result = await this.#send(this.#target(newest), message)
          if (result.gone) {
            gone.add(url)
            break
          }
        }
      } catch (err) {
        this.#opts.log.warn(`web push to ${new URL(url).host} failed`, err as Error)
      }
    }
    if (gone.size) {
      await account.updateObjects(
        TYPE,
        (live) => new Map([...live].filter(([, s]) => gone.has(s.url as string)).map(([id]) => [id, null])),
      )
      await this.refresh(account)
    }
  }

  /** The account's creation times within the last hour; accounts with none are forgotten. */
  #recentCreates(account: AccountId, now: number): number[] {
    for (const [id, times] of this.#created) {
      const kept = times.filter((t) => t > now - HOUR_MS)
      if (kept.length) this.#created.set(id, kept)
      else this.#created.delete(id)
    }
    const times = this.#created.get(account) ?? []
    this.#created.set(account, times)
    return times
  }

  close(): void {
    for (const stop of this.#active.values()) stop()
    this.#active.clear()
    for (const stop of this.#alerting.values()) stop()
    this.#alerting.clear()
    for (const timer of this.#expiry.values()) clearTimeout(timer)
    this.#expiry.clear()
  }

  methods(open: (ctx: MethodContext) => Promise<JmapAccount>): [string, MethodSpec][] {
    const get = async (args: Args, ctx: MethodContext) => {
      if ('accountId' in args) throw new MethodError('invalidArguments', 'PushSubscription/get takes no accountId')
      const account = await open(ctx)
      const ids = optStrList(args, 'ids')
      const properties = optStrList(args, 'properties')
      for (const p of properties ?? [])
        if (!PUSH_PROPERTIES.includes(p)) throw new MethodError('invalidArguments', `unknown property ${p}`)
      const live = await account.live(TYPE, ctx.signal)
      const list: Record<string, unknown>[] = []
      const notFound: string[] = []
      for (const id of ids ?? [...live.keys()]) {
        const s = live.get(id)
        if (!s) notFound.push(id)
        else {
          const { url: _u, keys: _k, expectedCode: _e, ...shown } = visible(s)
          list.push(pick(shown, properties))
        }
      }
      return { list, notFound }
    }

    const set = async (args: Args, ctx: MethodContext) => {
      if ('accountId' in args) throw new MethodError('invalidArguments', 'PushSubscription/set takes no accountId')
      const account = await open(ctx)
      const create = isObject(args.create) ? (args.create as Record<string, Record<string, unknown>>) : {}
      const update = isObject(args.update) ? (args.update as Record<string, Record<string, unknown>>) : {}
      const destroy = optStrList(args, 'destroy') ?? []
      checkState(
        typeof args.ifInState === 'string' ? args.ifInState : null,
        JmapAccount.state(await account.objects(TYPE)),
      )
      const result = new SetResult()
      const verify: { id: string; target: PushTarget; code: string }[] = []
      const maxExpires = this.#opts.now() + this.#opts.maxAgeMs
      const expiresArg = (v: unknown) => {
        if (v === undefined || v === null) return maxExpires
        const ms = typeof v === 'string' ? Date.parse(v) : Number.NaN
        if (Number.isNaN(ms)) throw invalidProperties(['expires'])
        return Math.min(ms, maxExpires)
      }
      const typesArg = (v: unknown) => {
        if (v === undefined || v === null) return null
        if (!Array.isArray(v) || !v.every((t) => typeof t === 'string')) throw invalidProperties(['types'])
        return v as string[]
      }
      await account.updateObjects(
        TYPE,
        async (live) => {
          const out = new Map<string, Record<string, unknown> | null>()
          const maxSubs = this.#opts.maxSubscriptions ?? DEFAULT_MAX_PUSH_SUBSCRIPTIONS
          const nowMs = this.#opts.now()
          const destroyed = new Set(destroy.map((rawId) => ctx.resolveId(rawId)))
          let activeCount = 0
          for (const [id, s] of live) if (!destroyed.has(id) && Date.parse(s.expires as string) > nowMs) activeCount++
          const recent = this.#recentCreates(account.id, nowMs)
          const byUrl = new Map([...live].filter(([id]) => !destroyed.has(id)).map(([id, s]) => [s.url as string, id]))
          for (const [cid, obj] of Object.entries(create))
            await result.each('create', cid, ctx, async () => {
              if (recent.length >= MAX_SUBSCRIPTIONS_PER_HOUR)
                throw new SetError('rateLimit', `at most ${MAX_SUBSCRIPTIONS_PER_HOUR} new push subscriptions per hour`)
              const unknown = Object.keys(obj).filter(
                (k) => !['deviceClientId', 'url', 'keys', 'expires', 'types'].includes(k),
              )
              if (unknown.length || obj.verificationCode !== undefined)
                throw invalidProperties([...unknown, ...('verificationCode' in obj ? ['verificationCode'] : [])])
              if (typeof obj.deviceClientId !== 'string' || !obj.deviceClientId)
                throw invalidProperties(['deviceClientId'])
              let url: URL
              try {
                url = new URL(String(obj.url))
              } catch {
                throw invalidProperties(['url'])
              }
              if (url.protocol !== 'https:' && !(this.#opts.allowHttp && url.protocol === 'http:'))
                throw invalidProperties(['url'], 'push endpoints must be https')
              // the endpoint names one browser registration: another subscription to it only repeats every push
              const replaced = byUrl.get(url.href)
              const replacedLive = replaced !== undefined && Date.parse(live.get(replaced)?.expires as string) > nowMs
              if (activeCount >= maxSubs && !replacedLive)
                throw new SetError('overQuota', `at most ${maxSubs} push subscriptions per account`)
              const keys = validKeys(obj.keys)
              const expires = expiresArg(obj.expires)
              const types = typesArg(obj.types)
              const id = newObjectId('p')
              const code = randomBytes(16).toString('hex')
              if (replaced !== undefined) {
                out.set(replaced, null)
                if (replacedLive) activeCount--
              }
              byUrl.set(url.href, id)
              out.set(id, {
                deviceClientId: obj.deviceClientId,
                url: url.href,
                keys,
                expires: iso(expires),
                types,
                verificationCode: null,
                expectedCode: code,
              })
              activeCount++
              recent.push(nowMs)
              ctx.createdIds.set(cid, id)
              verify.push({ id, target: { url: url.href, ...(keys ? { keys } : {}) }, code })
              result.created[cid] = { id, expires: iso(expires) }
            })
          for (const [rawId, patch] of Object.entries(update))
            await result.each('update', rawId, ctx, async () => {
              const id = ctx.resolveId(rawId)
              const current = live.get(id)
              if (!current || out.get(id) === null) throw new SetError('notFound')
              const bad = Object.keys(patch).filter((p) => !['verificationCode', 'expires', 'types'].includes(p))
              if (bad.length) throw invalidProperties(bad)
              const next = applyPatch(visible(current), patch)
              if (next.verificationCode !== current.verificationCode && next.verificationCode !== current.expectedCode)
                throw invalidProperties(['verificationCode'], 'wrong verification code')
              const expires = 'expires' in patch ? expiresArg(next.expires) : Date.parse(current.expires as string)
              out.set(id, { ...next, expires: iso(expires), types: typesArg(next.types) })
              result.updated[rawId] = 'expires' in patch ? { expires: iso(expires) } : null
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
      for (const [rawId, patch] of Object.entries(update))
        if ('verificationCode' in patch) {
          const refused = result.notUpdated?.[rawId]
          this.#opts.log.info(
            refused
              ? `push subscription ${rawId} not verified: ${(refused as { type?: string }).type}`
              : `push subscription ${rawId} verified`,
          )
        }
      for (const v of verify)
        this.#send(v.target, { '@type': 'PushVerification', pushSubscriptionId: v.id, verificationCode: v.code })
          .then((r) => {
            const host = new URL(v.target.url).host
            if (r.ok) this.#opts.log.info(`push verification for ${v.id} sent to ${host}`)
            else this.#opts.log.warn(`push verification to ${host} got ${r.status}`)
          })
          .catch((err) =>
            this.#opts.log.warn(`push verification to ${new URL(v.target.url).host} failed: ${(err as Error).message}`),
          )
      await this.refresh(account)
      const out = result.toJSON(account.id, '', '')
      const { accountId: _a, oldState: _o, newState: _n, ...rest } = out
      return rest
    }

    return [
      ['PushSubscription/get', { capability: CAP.core, handler: get }],
      ['PushSubscription/set', { capability: CAP.core, handler: set }],
    ]
  }
}
