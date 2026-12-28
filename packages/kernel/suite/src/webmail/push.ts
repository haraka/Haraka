import type { Translator } from 'haraka/i18n'
import { type BadgeDevice, badgeAction, inboxUnread, updateBadge } from './badge.ts'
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
import type { swText } from './sw.i18n.ts'

/** The text of a notice in the worker's language (`workerText(swText)`). */
export type NoticeText = Translator<typeof swText.en>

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
 * The types the webmail subscribes to. This server moves EmailDelivery only when mail is delivered to the Inbox (RFC
 * 8621 §1.5 leaves the choice to it); Email also changes on every read or move, and iOS needs a notification for every
 * push. CalendarAlert asks for the notification the server pushes when a calendar alert fires.
 */
export const PUSH_TYPES: readonly string[] = ['EmailDelivery', 'CalendarAlert']

/** What this browser registered: the PushSubscription id and the push endpoint it was made for. */
export interface PushRegistration {
  readonly id: Id
  readonly endpoint: string
  /** When the server was asked to make it (ms since epoch): the base of the wait for its verification push. */
  readonly at?: number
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
 * How long a made subscription waits for its verification push. A page that returns to the foreground while it is
 * still unverified (the iOS permission sheet closing, a tapped notification) must not replace it: the push is for its id.
 */
const VERIFY_WAIT_MS = 10 * 60_000

/**
 * Makes `sub` this device's only PushSubscription (RFC 8620 §7.2). `known` is what this browser registered before:
 * `url` and `keys` are write-only, so only it tells which subscription on the server is for this endpoint. That one
 * is kept, moved to PUSH_TYPES and renewed near its expiry; every other one of this device is destroyed, and without
 * a kept one a new subscription is made in the same request. `created`: a verification push is awaited, for a new
 * subscription or one still within `VERIFY_WAIT_MS` of its making.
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
  const waiting = known?.endpoint === sub.endpoint && known.at !== undefined && now - known.at < VERIFY_WAIT_MS
  const kept =
    known?.endpoint === sub.endpoint
      ? mine.find((s) => s.id === known.id && (s.verificationCode !== null || waiting))
      : undefined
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
    return { registration: known as PushRegistration, created: kept.verificationCode === null }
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
  return { registration: { id: created.id, endpoint: sub.endpoint, at: now }, created: true }
}

/** Destroys this device's PushSubscriptions on the server: the registered one and any older one. */
export async function unregisterPush(client: JmapClient, deviceClientId: string): Promise<void> {
  const res = await client.call<GetResponse<ServerSubscription>>('PushSubscription/get', {
    accountId: undefined,
    ids: null,
    properties: ['deviceClientId'],
  })
  const destroy = res.list.filter((s) => s.deviceClientId === deviceClientId).map((s) => s.id)
  if (!destroy.length) return
  const set = await client.call<SetResponse<unknown>>('PushSubscription/set', { accountId: undefined, destroy })
  const [failed] = Object.values(set.notDestroyed ?? {})
  if (failed !== undefined) throw new JmapError(failed.type, failed.description ?? failed.type)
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

/** A verification push the service worker kept for the page, which may be closed or deaf when the push arrives. */
export interface PendingVerify {
  readonly id: Id
  readonly code: string
  /** ms since epoch */
  readonly at: number
}

export interface VerifyStore {
  read(): Promise<PendingVerify | null>
  clear(): Promise<void>
}

/** A verification push older than this is not worth answering: the subscription it names has been replaced. */
const PENDING_VERIFY_MS = 10 * 60_000

/** Answers the verification the worker kept, once; false when none is kept or it is too old. Throws if refused. */
export async function finishPendingVerify(client: JmapClient, store: VerifyStore, now = Date.now()): Promise<boolean> {
  const pending = await store.read()
  if (pending === null) return false
  await store.clear()
  if (now - pending.at > PENDING_VERIFY_MS) return false
  await verifyPush(client, pending.id, pending.code)
  return true
}

export type PushAction =
  | { readonly kind: 'verify'; readonly id: Id; readonly code: string }
  | { readonly kind: 'notify'; readonly accounts: readonly Id[]; readonly tag: string; readonly url: string }
  | ({ readonly kind: 'alert' } & MailNotice)

/**
 * What the service worker does with a push payload: a PushVerification goes to an open page to finish the
 * subscription; a StateChange with new mail names the accounts to look in, and the tag and url of the generic notice
 * (`genericNotice`) to show when the worker cannot tell more. Email is still accepted from subscriptions made before PUSH_TYPES. A
 * CalendarAlert carries its notification, with a webmail route for `url`.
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
    title?: unknown
    body?: unknown
    tag?: unknown
    url?: unknown
  }
  if (d['@type'] === 'PushVerification' && d.pushSubscriptionId && d.verificationCode)
    return { kind: 'verify', id: d.pushSubscriptionId, code: d.verificationCode }
  if (d['@type'] === 'CalendarAlert') {
    const { title, body, tag, url } = d
    if (typeof title !== 'string' || typeof body !== 'string' || typeof tag !== 'string') return null
    if (typeof url !== 'string' || !url.startsWith('#/')) return null
    return { kind: 'alert', title, body, tag, url: `${appUrl}${url}` }
  }
  if (d['@type'] !== 'StateChange') return null
  const accounts = Object.entries(d.changed ?? {})
    .filter(([, types]) => 'EmailDelivery' in types || 'Email' in types)
    .map(([id]) => id)
  if (!accounts.length) return null
  return {
    kind: 'notify',
    tag: 'new-mail',
    url: `${appUrl}#/`,
    accounts,
  }
}

/** The notice for a push that said there is mail the worker could not look up. */
export const genericNotice = (text: NoticeText, action: Extract<PushAction, { kind: 'notify' }>): MailNotice => ({
  title: text.t('mail.title'),
  body: text.t('mail.body'),
  tag: action.tag,
  url: action.url,
})

/**
 * A notification: plain text, `tag` replaces an earlier one with the same tag, `url` opens on click. It is also the
 * notification's `data`.
 */
export interface MailNotice {
  readonly title: string
  readonly body: string
  readonly tag: string
  readonly url: string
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

/** The newest message a notification was shown for, per account: later pushes notify only for newer ones. */
export interface PushMark {
  readonly id: Id
  readonly receivedAt: UTCDate
}

export interface NewMail {
  readonly mailboxes: readonly Pick<Mailbox, 'id' | 'role' | 'unreadEmails'>[]
  /** Newest first. */
  readonly emails: readonly PushEmail[]
}

/** Unread mail fetched per push: mail outside the Inbox is dropped after the query and takes slots. */
const LOOKUP_LIMIT = 10
const PUSH_PROPERTIES = ['id', 'from', 'subject', 'preview', 'receivedAt', 'keywords', 'mailboxIds']

/** The mailboxes with their unread counts and the newest unread messages, in one request. */
export async function fetchNewMail(client: JmapClient, signal: AbortSignal): Promise<NewMail> {
  const b = client.batch()
  const boxes = b.call<GetResponse<Pick<Mailbox, 'id' | 'role' | 'unreadEmails'>>>('Mailbox/get', {
    ids: null,
    properties: ['role', 'unreadEmails'],
  })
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

const PREVIEW_CHARS = 120

/**
 * The notifications for the mail of an account that arrived in its Inbox since `mark`, and the mark to keep: one per
 * message, titled `sender: subject` over the start of its preview, tagged with its id and opening it. Oldest first, so
 * the newest is shown last and lies on top. Only the newest message counts on the first push (no mark). `account`:
 * a shared account the message routes open in.
 */
export function newMailNotices(
  mail: NewMail,
  mark: PushMark | null,
  appUrl: string,
  text: NoticeText,
  account?: Id,
): { readonly notices: readonly MailNotice[]; readonly mark: PushMark | null } {
  const inbox = mail.mailboxes.find((m) => m.role === 'inbox')?.id
  const wanted = (e: PushEmail) => !e.keywords.$seen && inbox !== undefined && e.mailboxIds[inbox] === true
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
  if (newest === undefined) return { notices: [], mark }
  const notices = fresh.toReversed().map((e) => {
    const route = formatRoute({ kind: 'mail', mailboxId: inbox as Id, search: '', thread: e.id, account })
    return {
      // the Web Notifications API has no subtitle (a native notification's bold second line)
      title: text.t('notice.title', { sender: sender(e, text), subject: subject(e, text) }),
      body: clip(plain(e.preview), PREVIEW_CHARS),
      tag: e.id,
      url: `${appUrl}${route}`,
    }
  })
  return { notices, mark: { id: newest.id, receivedAt: newest.receivedAt } }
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
}

/**
 * The notifications for a StateChange: one per new message in the accounts' Inboxes, none when there is nothing new
 * (a burst of deliveries the first lookup already saw, or mail deleted or read since). A failed lookup, or an account
 * the user cannot read, gives the generic notice: there may be new mail.
 */
export async function pushNotices(
  action: Extract<PushAction, { kind: 'notify' }>,
  io: PushIo,
  appUrl: string,
  text: NoticeText,
): Promise<MailNotice[]> {
  const inAccount = async (account: Id): Promise<readonly MailNotice[] | null> => {
    const got = await io.lookUp(account)
    if (got === null) return null
    const next = newMailNotices(got.mail, got.mark, appUrl, text, got.name === null ? undefined : account)
    if (next.mark === null || !next.notices.length) return []
    await io.keep(account, next.mark)
    return got.name === null
      ? next.notices
      : next.notices.map((n) => ({
          ...n,
          title: text.t('notice.account', { account: got.name as string, title: n.title }),
        }))
  }
  const found = await Promise.all(action.accounts.map((a) => inAccount(a).catch(() => null)))
  const fresh = found.flatMap((f) => f ?? [])
  if (fresh.length || !found.includes(null)) return fresh
  return [genericNotice(text, action)]
}

/**
 * A new-mail push, as the service worker handles it: shows the notices of the lookup `open` makes, then sets the badge
 * to the user's own Inbox unread count from that same lookup. The notification never waits for the badge, and a failed
 * lookup (the generic notice) leaves the badge as it is.
 */
export async function handleNotify(
  action: Extract<PushAction, { kind: 'notify' }>,
  open: () => Promise<PushIo>,
  board: NoticeBoard,
  device: BadgeDevice,
  appUrl: string,
  text: NoticeText,
): Promise<void> {
  let unread: number | null = null
  const notices = await open()
    .then((io) =>
      pushNotices(
        action,
        {
          keep: io.keep,
          lookUp: async (account) => {
            const got = await io.lookUp(account)
            if (got?.name === null) unread = inboxUnread(got.mail.mailboxes)
            return got
          },
        },
        appUrl,
        text,
      ),
    )
    .catch(() => [genericNotice(text, action)])
  await showPush(board, notices)
  try {
    const enabled = await device.enabled()
    await updateBadge(
      badgeAction({ supported: device.supported, enabled, signedIn: true, unread, shown: null }),
      device,
    )
  } catch {}
}

/**
 * The part of a ServiceWorkerRegistration that shows notices, a seam for tests. TypeScript's DOM types dropped
 * `renotify`; Chromium still reads it.
 */
export interface NoticeBoard {
  getNotifications(filter: { tag: string }): Promise<readonly { close(): void }[]>
  showNotification(
    title: string,
    options: { readonly body: string; readonly tag: string; readonly renotify: boolean; readonly data: MailNotice },
  ): Promise<void>
}

/**
 * Shows a notice in place of the one on display under its tag. iOS adds a notification for every showNotification
 * even under a tag already on display, so the old one is closed first. A failure to close still shows the new notice:
 * iOS revokes the subscription of a push that shows nothing.
 */
export async function showNotice(board: NoticeBoard, n: MailNotice): Promise<void> {
  try {
    for (const old of await board.getNotifications({ tag: n.tag })) old.close()
  } catch {}
  // renotify false: on Chromium the generic notice shown again under its tag replaces the old one silently
  await board.showNotification(n.title, { body: n.body, tag: n.tag, renotify: false, data: n })
}

/**
 * Shows a push's notices one after another, so the newest lies on top. A push with none shows nothing: a notice for
 * it would read "No new messages".
 */
export async function showPush(board: NoticeBoard, notices: readonly MailNotice[]): Promise<void> {
  for (const n of notices) await showNotice(board, n)
}

/**
 * Runs tasks one at a time, in call order; a failed task does not stop the next. The service worker handles pushes
 * through it, so pushes arriving together cannot each read the mark before another has stored its own.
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

function sender(e: PushEmail, text: NoticeText): string {
  const a = e.from?.[0]
  return plain(a?.name ?? '') || plain(a?.email ?? '') || text.t('sender.unknown')
}

function subject(e: PushEmail, text: NoticeText): string {
  return plain(e.subject ?? '') || text.t('subject.none')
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
