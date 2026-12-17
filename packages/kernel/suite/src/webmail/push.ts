import type { JmapClient } from './jmap/client.ts'
import { JmapError } from './jmap/client.ts'
import type {
  EmailAddress,
  GetResponse,
  Id,
  Mailbox,
  QueryResponse,
  SetResponse,
  StateChange,
  UTCDate,
} from './jmap/types.ts'
import { formatRoute } from './routes.ts'

/** RFC 9749: the server's VAPID public key, base64url, or null when it offers none. */
export function vapidKey(client: JmapClient): string | null {
  if (!client.hasCapability('urn:ietf:params:jmap:webpush-vapid')) return null
  const cap = client.session.capabilities['urn:ietf:params:jmap:webpush-vapid'] as { applicationServerKey?: string }
  return cap.applicationServerKey ?? null
}

/** The browser's subscription (`PushSubscription.toJSON()`). */
export interface BrowserSubscription {
  readonly endpoint: string
  readonly keys: { readonly p256dh: string; readonly auth: string }
}

/**
 * The types the webmail subscribes to. EmailDelivery changes only when mail is delivered (RFC 8621 §1.5); Email also
 * changes on every read or move, and iOS needs a notification for every push.
 */
export const PUSH_TYPES: readonly string[] = ['EmailDelivery']

/** What this browser registered: the PushSubscription id and the push endpoint it was made for. */
export interface PushRegistration {
  readonly id: Id
  readonly endpoint: string
}

interface ServerSubscription {
  readonly id: Id
  readonly deviceClientId: string
  readonly verificationCode: string | null
  readonly expires: UTCDate | null
  readonly types: readonly string[] | null
}

/** The server caps a subscription's life (a week by default): one this close to its end is renewed. */
const RENEW_MS = 3 * 86_400_000

/**
 * Makes `sub` this device's only PushSubscription (RFC 8620 §7.2). `known` is what this browser registered before:
 * `url` and `keys` are write-only, so only it tells which subscription on the server is for this endpoint. That one
 * is kept, moved to PUSH_TYPES and renewed near its expiry; every other one of this device is destroyed, and without
 * a kept one a new subscription is made in the same request. `created`: the server pushes a verification for it.
 */
export async function registerPush(
  client: JmapClient,
  sub: BrowserSubscription,
  deviceClientId: string,
  known: PushRegistration | null,
  now = Date.now(),
): Promise<{ readonly registration: PushRegistration; readonly created: boolean }> {
  // PushSubscription is not per account (RFC 8620 §7.2): a present-but-undefined accountId stops the client adding
  // one and is dropped from the JSON.
  const res = await client.call<GetResponse<ServerSubscription>>('PushSubscription/get', {
    accountId: undefined,
    ids: null,
    properties: ['deviceClientId', 'verificationCode', 'expires', 'types'],
  })
  const mine = res.list.filter((s) => s.deviceClientId === deviceClientId)
  const kept =
    known?.endpoint === sub.endpoint ? mine.find((s) => s.id === known.id && s.verificationCode !== null) : undefined
  const destroy = mine.filter((s) => s !== kept).map((s) => s.id)
  if (kept !== undefined) {
    const patch: Record<string, unknown> = {}
    if (JSON.stringify(kept.types) !== JSON.stringify(PUSH_TYPES)) patch.types = PUSH_TYPES
    if (kept.expires !== null && Date.parse(kept.expires) - now < RENEW_MS) patch.expires = null
    const changes = {
      ...(Object.keys(patch).length ? { update: { [kept.id]: patch } } : {}),
      ...(destroy.length ? { destroy } : {}),
    }
    if (Object.keys(changes).length) await client.call('PushSubscription/set', { accountId: undefined, ...changes })
    return { registration: { id: kept.id, endpoint: sub.endpoint }, created: false }
  }
  const set = await client.call<SetResponse<{ id: Id }>>('PushSubscription/set', {
    accountId: undefined,
    create: { p: { deviceClientId, url: sub.endpoint, keys: sub.keys, types: PUSH_TYPES } },
    ...(destroy.length ? { destroy } : {}),
  })
  const created = set.created?.p
  if (!created) {
    const err = set.notCreated?.p
    throw new JmapError(err?.type ?? 'serverFail', err?.description ?? 'The server refused the push subscription')
  }
  return { registration: { id: created.id, endpoint: sub.endpoint }, created: true }
}

/** Completes the subscription with the code the server pushed (RFC 8620 §7.2.2). */
export async function verifyPush(client: JmapClient, id: Id, code: string): Promise<void> {
  const res = await client.call<SetResponse<unknown>>('PushSubscription/set', {
    accountId: undefined,
    update: { [id]: { verificationCode: code } },
  })
  const err = res.notUpdated?.[id]
  if (err !== undefined) throw new JmapError(err.type, err.description ?? err.type)
}

export type PushAction =
  | { readonly kind: 'verify'; readonly id: Id; readonly code: string }
  | ({ readonly kind: 'notify'; readonly accounts: readonly Id[] } & MailNotice)

/**
 * What the service worker does with a push payload: a PushVerification goes to an open page to finish the
 * subscription; a StateChange with new mail names the accounts to look in, and the generic "New mail" notification
 * to show when the worker cannot tell more. Email is still accepted from subscriptions made before PUSH_TYPES.
 */
export function pushAction(payload: string, appUrl: string): PushAction | null {
  let data: unknown
  try {
    data = JSON.parse(payload)
  } catch {
    return null
  }
  if (typeof data !== 'object' || data === null) return null
  const d = data as {
    '@type'?: string
    pushSubscriptionId?: string
    verificationCode?: string
    changed?: StateChange['changed']
  }
  if (d['@type'] === 'PushVerification' && d.pushSubscriptionId && d.verificationCode)
    return { kind: 'verify', id: d.pushSubscriptionId, code: d.verificationCode }
  if (d['@type'] !== 'StateChange') return null
  const accounts = Object.entries(d.changed ?? {})
    .filter(([, types]) => 'EmailDelivery' in types || 'Email' in types)
    .map(([id]) => id)
  if (!accounts.length) return null
  return {
    kind: 'notify',
    title: 'New mail',
    body: 'You have new messages',
    tag: 'new-mail',
    url: `${appUrl}#/`,
    count: 0,
    lines: [],
    accounts,
  }
}

/**
 * A notification: plain text, `tag` replaces an earlier one with the same tag, `url` opens on click. It is also the
 * notification's `data`: a later notice merges its `count` of messages and the newest of their `sender: subject`
 * `lines`. The generic notice counts none.
 */
export interface MailNotice {
  readonly title: string
  readonly body: string
  readonly tag: string
  readonly url: string
  readonly count: number
  readonly lines: readonly string[]
}

export interface PushEmail {
  readonly id: Id
  readonly from: readonly EmailAddress[] | null
  readonly subject: string | null
  readonly preview: string
  readonly receivedAt: UTCDate
  readonly keywords: Readonly<Record<string, boolean>>
  readonly mailboxIds: Readonly<Record<Id, boolean>>
}

/**
 * The newest message a notification was shown for, per account: later pushes notify only for newer ones. A push with
 * nothing new shows `notice` again.
 */
export interface PushMark {
  readonly id: Id
  readonly receivedAt: UTCDate
  /** Absent from marks kept by earlier versions of the worker. */
  readonly notice?: MailNotice
}

export interface NewMail {
  readonly mailboxes: readonly Pick<Mailbox, 'id' | 'role'>[]
  /** Newest first. */
  readonly emails: readonly PushEmail[]
}

/** Unread mail fetched per push: Junk, Trash, Sent and Drafts messages are dropped after the query and take slots. */
const LOOKUP_LIMIT = 10
const PUSH_PROPERTIES = ['id', 'from', 'subject', 'preview', 'receivedAt', 'keywords', 'mailboxIds']

/** The mailboxes and the newest unread messages, in one request. */
export async function fetchNewMail(client: JmapClient, signal: AbortSignal): Promise<NewMail> {
  const b = client.batch()
  const boxes = b.call<GetResponse<Pick<Mailbox, 'id' | 'role'>>>('Mailbox/get', { ids: null, properties: ['role'] })
  const query = b.call<QueryResponse>('Email/query', {
    filter: { operator: 'AND', conditions: [{ notKeyword: '$seen' }, { notKeyword: '$draft' }] },
    sort: [{ property: 'receivedAt', isAscending: false }],
    limit: LOOKUP_LIMIT,
  })
  const got = b.call<GetResponse<PushEmail>>('Email/get', { '#ids': query.ref('/ids'), properties: PUSH_PROPERTIES })
  await b.send(signal)
  const [mailboxes, ids, emails] = await Promise.all([boxes.result, query.result, got.result])
  // RFC 8620 §5.1 leaves the order of Email/get's list open
  const byId = new Map(emails.list.map((e) => [e.id, e]))
  return { mailboxes: mailboxes.list, emails: ids.ids.flatMap((id) => byId.get(id) ?? []) }
}

/** Mail in these is not worth a notification. */
const QUIET_ROLES = new Set(['junk', 'trash', 'sent', 'drafts'])
const PREVIEW_CHARS = 120
const LISTED = 3

/** The tag of every mail notice of an account: each replaces the one before. */
function noticeTag(account: Id): string {
  return `new-mail:${account}`
}

/**
 * The notification for the mail of `account` that arrived since `mark`, and the mark to keep: one message is titled
 * `sender: subject` over the start of its preview and opens it; several are counted and open the Inbox. Only the
 * newest message counts on the first push (no mark). A null notice: nothing new.
 */
export function newMailNotice(
  mail: NewMail,
  mark: PushMark | null,
  appUrl: string,
  account: Id,
): { readonly notice: MailNotice | null; readonly mark: PushMark | null } {
  const quiet = new Set(mail.mailboxes.filter((m) => QUIET_ROLES.has(m.role ?? '')).map((m) => m.id))
  const folderOf = (e: PushEmail) => Object.keys(e.mailboxIds).find((id) => !quiet.has(id))
  const wanted = (e: PushEmail) => !e.keywords.$seen && folderOf(e) !== undefined
  let fresh: PushEmail[]
  if (mark === null) fresh = mail.emails.filter(wanted).slice(0, 1)
  else {
    const markedAt = Date.parse(mark.receivedAt)
    // the marked message itself may be gone from the list (read since); then only later mail is new
    const listed = mail.emails.some((e) => e.id === mark.id)
    fresh = []
    for (const e of mail.emails) {
      if (e.id === mark.id) break
      const at = Date.parse(e.receivedAt)
      if (wanted(e) && (at > markedAt || (at === markedAt && listed))) fresh.push(e)
    }
  }
  const [newest] = fresh
  if (newest === undefined) return { notice: null, mark }
  const next = { id: newest.id, receivedAt: newest.receivedAt }
  const lines = fresh.slice(0, LISTED).map((e) => `${sender(e)}: ${subject(e)}`)
  if (fresh.length > 1) return { notice: counted(fresh.length, lines, noticeTag(account), appUrl), mark: next }
  const route = formatRoute({ kind: 'mail', mailboxId: folderOf(newest) as Id, search: '', thread: newest.id })
  return {
    notice: {
      // the Web Notifications API has no subtitle (a native notification's bold second line)
      title: lines[0] as string,
      body: clip(plain(newest.preview), PREVIEW_CHARS),
      tag: noticeTag(account),
      url: `${appUrl}${route}`,
      count: 1,
      lines,
    },
    mark: next,
  }
}

/** Several messages, `lines` newest first: counted, the newest listed, opening the Inbox. */
function counted(count: number, lines: readonly string[], tag: string, appUrl: string): MailNotice {
  const listed = lines.slice(0, LISTED)
  return { title: `${count} new messages`, body: listed.join('\n'), tag, url: `${appUrl}#/`, count, lines: listed }
}

/** One account's new mail and its mark, as the service worker finds them; null for an account the user cannot read. */
export interface AccountMail {
  readonly mail: NewMail
  readonly mark: PushMark | null
  /** Shown before the title; null for the user's own account. */
  readonly name: string | null
}

/** The service worker's I/O, a seam for tests. Any function throws when the lookup fails. */
export interface PushIo {
  lookUp(account: Id): Promise<AccountMail | null>
  keep(account: Id, mark: PushMark): Promise<void>
  /** The notice still on display under `tag` (`registration.getNotifications`): null once dismissed or opened. */
  shown(tag: string): Promise<MailNotice | null>
}

/**
 * The notifications for a StateChange: one per account with new mail, under the account's tag. New mail while that
 * account's notice is on display merges into it, so a burst delivered as separate pushes counts up in one notification.
 * iOS demands a notification for every push (userVisibleOnly), so a push with nothing new shows the last notice again,
 * which replaces it instead of adding one (a burst of deliveries the first lookup already saw). The generic notice is
 * left for a failed lookup, or when there is no notice to show again.
 */
export async function pushNotices(
  action: Extract<PushAction, { kind: 'notify' }>,
  io: PushIo,
  appUrl: string,
): Promise<MailNotice[]> {
  const inAccount = async (account: Id): Promise<{ fresh: MailNotice | null; last: MailNotice | null }> => {
    const got = await io.lookUp(account)
    if (got === null) return { fresh: null, last: null }
    const next = newMailNotice(got.mail, got.mark, appUrl, account)
    if (next.notice === null || next.mark === null) return { fresh: null, last: got.mark?.notice ?? null }
    const shown = await io.shown(next.notice.tag)
    const merged =
      shown === null
        ? next.notice
        : counted(shown.count + next.notice.count, [...next.notice.lines, ...shown.lines], next.notice.tag, appUrl)
    const notice = got.name === null ? merged : { ...merged, title: `${got.name}: ${merged.title}` }
    await io.keep(account, { ...next.mark, notice })
    return { fresh: notice, last: null }
  }
  const found = await Promise.all(action.accounts.map((a) => inAccount(a).catch(() => null)))
  const fresh = found.flatMap((f) => f?.fresh ?? [])
  if (fresh.length) return fresh
  const last = found.find((f) => f?.last)?.last ?? null
  const { title, body, tag, url, count, lines } = action
  const generic = { title, body, tag, url, count, lines }
  return found.includes(null) || last === null ? [generic] : [last]
}

/**
 * Runs tasks one at a time, in call order; a failed task does not stop the next. The service worker handles pushes
 * through it, so pushes arriving together cannot each read the mark before another has stored its notice.
 */
export function oneAtATime(): <T>(task: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve()
  return (task) => {
    const run = last.then(task)
    last = run.catch(() => {})
    return run
  }
}

/** A window of the web app, as the service worker sees it (WindowClient). */
export interface AppWindow {
  readonly url: string
  focus(): Promise<unknown>
  postMessage(message: unknown): void
}

/** The service worker's `clients`, a seam for tests: its windows in any state, controlled or not. */
export interface AppWindows {
  matchAll(): Promise<readonly AppWindow[]>
  openWindow(url: string): Promise<AppWindow | null>
}

/**
 * A tap on a notification: shows its `url` (a message or the Inbox) in a window of the app, an open one focused. The
 * window moves itself on an `open-notice` message (noticeUrl): WindowClient.navigate rejects for a window this worker
 * does not control. iOS may start the app at its start URL for the tap and refuse the window asked for; that window is
 * told instead.
 */
export async function openNotice(url: string, appUrl: string, windows: AppWindows): Promise<void> {
  const open = async (): Promise<AppWindow | null> =>
    (await windows.matchAll()).find((w) => w.url.startsWith(appUrl)) ?? null
  const found = await open()
  const message = { type: 'open-notice', url }
  if (found !== null) {
    found.postMessage(message)
    await found.focus()
    return
  }
  const opened = (await windows.openWindow(url).catch(() => null)) ?? (await open())
  opened?.postMessage(message)
}

/** The url an `open-notice` message from the service worker asks the page to show; null for anything else. */
export function noticeUrl(data: unknown, appUrl: string): string | null {
  const m = data as { type?: unknown; url?: unknown } | null
  if (m?.type !== 'open-notice' || typeof m.url !== 'string' || !m.url.startsWith(appUrl)) return null
  return m.url
}

function sender(e: PushEmail): string {
  const a = e.from?.[0]
  return plain(a?.name ?? '') || plain(a?.email ?? '') || 'Unknown sender'
}

function subject(e: PushEmail): string {
  return plain(e.subject ?? '') || '(no subject)'
}

/** One line of text: control characters and bidi overrides (which could reverse how a name reads) become spaces. */
function plain(s: string): string {
  return s
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function clip(s: string, max: number): string {
  const chars = [...s]
  return chars.length <= max ? s : `${chars.slice(0, max).join('').trimEnd()}…`
}

/** What the page knows about where it runs: `navigator.standalone` and `(display-mode: standalone)`. */
export interface PageEnv {
  readonly userAgent: string
  readonly maxTouchPoints: number
  readonly standalone: boolean
  readonly displayStandalone: boolean
}

/**
 * iPhone and iPad Safari offer Web Push only to a web app opened from the Home Screen. iPadOS asks for the desktop
 * site, so an iPad reads as a Mac with a touch screen.
 */
export function needsHomeScreen(env: PageEnv): boolean {
  const ios = /iPhone|iPad|iPod/.test(env.userAgent) || (env.userAgent.includes('Macintosh') && env.maxTouchPoints > 1)
  return ios && !env.standalone && !env.displayStandalone
}
