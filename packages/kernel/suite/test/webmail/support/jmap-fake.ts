/**
 * A small JMAP server (RFC 8620 core, RFC 8621 mail, submission, vacation) in memory, plus the `/auth` endpoints
 * the webmail logs in through. It stands in for s-jmap and s-auth in tests and in the Playwright run until the
 * suite server serves both. Written from the RFCs only.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { type Change, MethodError, type Obj, windowChanges } from './fake-core.ts'
import { FILENODE_CAPABILITY, FileTree, type FilesOptions } from './files-fake.ts'
import { MAX_SNOOZE_SECONDS, SNOOZE, snoozedView, snoozeUpdate, wakeDue } from './snooze-fake.ts'
type Addr = { name: string | null; email: string }

export interface FakeEmail {
  id: string
  blobId: string
  threadId: string
  mailboxIds: Record<string, true>
  keywords: Record<string, true>
  size: number
  receivedAt: string
  sentAt: string
  messageId: string[]
  inReplyTo: string[] | null
  references: string[] | null
  from: Addr[]
  to: Addr[]
  cc: Addr[]
  bcc: Addr[]
  replyTo: Addr[] | null
  subject: string
  text: string | null
  html: string | null
  attachments: { blobId: string; type: string; name: string; size: number; cid: string | null; disposition: string }[]
  /** The wake time and return folder of a snoozed message (the snooze capability). */
  snoozed?: { until: number; returnTo: string }
  /** Authentication-Results fields, topmost first. */
  authResults?: string[]
  /** Received fields, topmost first. */
  received?: string[]
}

export interface FakeMailbox {
  id: string
  name: string
  parentId: string | null
  role: string | null
  sortOrder: number
  isSubscribed: boolean
  /** The user's right to set `$seen` here (myRights); true when absent. */
  maySetSeen?: boolean
}

const TYPES = ['Mailbox', 'Email', 'Thread', 'Identity', 'EmailSubmission', 'VacationResponse', 'FileNode'] as const
type TypeName = (typeof TYPES)[number]

export class FakeAccount {
  readonly id: string
  readonly username: string
  readonly password: string
  readonly mailboxes = new Map<string, FakeMailbox>()
  readonly emails = new Map<string, FakeEmail>()
  readonly identities = new Map<string, Obj>()
  readonly submissions = new Map<string, Obj>()
  readonly blobs = new Map<string, { type: string; data: Uint8Array }>()
  /** The account's files (the filenode capability); undefined when the fake runs without them. */
  readonly files: FileTree | undefined
  webmail: Obj = {
    id: 'singleton',
    remoteImages: 'ask',
    remoteImageSenders: [],
    language: '',
    appearance: {},
    labels: {},
  }
  webmailState = 0
  vacation: Obj = {
    id: 'singleton',
    isEnabled: false,
    fromDate: null,
    toDate: null,
    subject: null,
    textBody: null,
    htmlBody: null,
  }
  readonly state: Record<TypeName, number> = {
    Mailbox: 0,
    Email: 0,
    Thread: 0,
    Identity: 0,
    EmailSubmission: 0,
    VacationResponse: 0,
    FileNode: 0,
  }
  readonly changes: Record<TypeName, Change[]> = {
    Mailbox: [],
    Email: [],
    Thread: [],
    Identity: [],
    EmailSubmission: [],
    VacationResponse: [],
    FileNode: [],
  }
  readonly querySnapshots = new Map<string, string[]>()
  /** Emails whose updates Email/set refuses (`forbidden`). */
  readonly locked = new Set<string>()
  readonly threadSizes = new Map<string, number>()
  totp: string | undefined
  /** The clock the fake's snooze reads; a test sets it to move time. */
  now: () => number = Date.now
  filesQuota: number | undefined
  /** JSContact cards (JMAP Contacts) for address suggestions; `c2` has a name and an address too long for one narrow row. */
  readonly cards: Obj[] = [
    { id: 'c1', name: { full: 'Zoe Card' }, emails: { e1: { address: 'zoe@cards.example' } } },
    {
      id: 'c2',
      name: { full: 'Maximilian Montgomery-Fotherington' },
      emails: { e1: { address: 'maximilian.montgomery-fotherington@example.co.uk' } },
    },
  ]
  #seq = 0

  constructor(username: string, password: string, name: string, files?: FilesOptions) {
    this.id = `a${randomBytes(4).toString('hex')}`
    this.username = username
    this.password = password
    const roles: [string, string | null][] = [
      ['Inbox', 'inbox'],
      ['Drafts', 'drafts'],
      ['Sent', 'sent'],
      ['Archive', 'archive'],
      ['Junk', 'junk'],
      ['Trash', 'trash'],
    ]
    roles.forEach(([n, role], i) => {
      const id = this.newId('m')
      this.mailboxes.set(id, { id, name: n, parentId: null, role, sortOrder: i + 1, isSubscribed: true })
    })
    const iid = this.newId('i')
    this.identities.set(iid, {
      id: iid,
      name,
      email: username,
      replyTo: null,
      bcc: null,
      textSignature: '',
      htmlSignature: '',
      mayDelete: false,
    })
    if (files !== undefined) this.files = new FileTree(this, files)
  }

  newId(prefix: string): string {
    this.#seq += 1
    return `${prefix}${this.#seq.toString(36)}`
  }

  role(role: string): FakeMailbox {
    for (const m of this.mailboxes.values()) if (m.role === role) return m
    throw new Error(`no ${role}`)
  }

  bump(type: TypeName, id: string, kind: Change['kind'], countsOnly = false): void {
    this.state[type] += 1
    this.changes[type].push({ state: this.state[type], id, kind, countsOnly })
  }

  addBlob(data: Uint8Array, type: string): string {
    const id = `b${randomUUID().replace(/-/g, '').slice(0, 20)}`
    this.blobs.set(id, { type, data })
    return id
  }

  /** Stores an email and records every change it causes (thread, mailbox counts). */
  insert(input: Omit<FakeEmail, 'id' | 'blobId' | 'threadId' | 'size'> & { threadId?: string }): FakeEmail {
    const id = this.newId('e')
    const raw = rfc5322(input)
    const blobId = this.addBlob(new TextEncoder().encode(raw), 'message/rfc822')
    const threadId = input.threadId ?? this.threadFor(input) ?? this.newId('t')
    const email: FakeEmail = { ...input, id, blobId, threadId, size: raw.length }
    const newThread = !this.threadSizes.has(threadId)
    this.threadSizes.set(threadId, (this.threadSizes.get(threadId) ?? 0) + 1)
    this.emails.set(id, email)
    this.bump('Email', id, 'created')
    this.bump('Thread', threadId, newThread ? 'created' : 'updated')
    for (const m of Object.keys(email.mailboxIds)) this.bump('Mailbox', m, 'updated', true)
    return email
  }

  threadFor(input: {
    inReplyTo: string[] | null
    references: string[] | null
    messageId: string[]
  }): string | undefined {
    const refs = new Set([...(input.inReplyTo ?? []), ...(input.references ?? [])])
    if (refs.size === 0) return undefined
    for (const e of this.emails.values()) if (e.messageId.some((m) => refs.has(m))) return e.threadId
    return undefined
  }

  thread(threadId: string): FakeEmail[] {
    return [...this.emails.values()]
      .filter((e) => e.threadId === threadId)
      .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
  }

  destroyEmail(id: string): void {
    const e = this.emails.get(id)
    if (e === undefined) return
    this.emails.delete(id)
    const left = (this.threadSizes.get(e.threadId) ?? 1) - 1
    if (left === 0) this.threadSizes.delete(e.threadId)
    else this.threadSizes.set(e.threadId, left)
    this.bump('Email', id, 'destroyed')
    this.bump('Thread', e.threadId, left ? 'updated' : 'destroyed')
    for (const m of Object.keys(e.mailboxIds)) this.bump('Mailbox', m, 'updated', true)
  }
}

export interface FakeUser {
  readonly username: string
  readonly password: string
  readonly name: string
  /** A fixed second-factor code (s-auth answers `totp-required` without one). */
  readonly totp?: string
  /** The user's files have a quota of their own, of this many octets (a small one for the near-full screens). */
  readonly filesQuota?: number
}

export interface FakeOptions {
  readonly users?: readonly FakeUser[]
  readonly maxCallsInRequest?: number
  /** Advertise VacationResponse; true by default. */
  readonly vacation?: boolean
  /** Advertised `maxDelayedSend` seconds (RFC 8621 §7); 0 (default) means no server-side hold. */
  readonly maxDelayedSend?: number
  /** The mail storage limit in octets (RFC 9425); `false` leaves quotas out. Default 1 GiB. */
  readonly quota?: number | false
  /** Advertised; also the cap on an Email/query `limit` (RFC 8620 §5.5). Default 500. */
  readonly maxObjectsInGet?: number
  /** Advertised; a larger Email/set update is refused with requestTooLarge (RFC 8620 §5.3). Default 500. */
  readonly maxObjectsInSet?: number
  /** Serves WebmailSettings and ImageProxy/sign (the webmail capability) with this signer. */
  readonly imageProxy?: { sign(url: string): string | null }
  /** The session's `defaultLanguage` (the user's domain, else the server's); absent: the session names none. */
  readonly defaultLanguage?: string
  /**
   * The filenode capability: on by default, `false` leaves it out. `pool: 'shared'` (default) counts files and mail
   * against one Quota; `'separate'` gives the files their own, of `limit` octets (default 1 GiB).
   */
  readonly files?: false | { readonly pool?: 'shared' | 'separate'; readonly limit?: number }
  /** The calendars capability with one empty default calendar (no event can be made); off by default. */
  readonly calendar?: boolean
  /** The snooze capability: the `snoozed` property, and the Snoozed folder on the first snooze; off by default. */
  readonly snooze?: boolean
}

interface EventStream {
  readonly account: string
  readonly types: Set<string>
  send(text: string): void
  close(): void
}

interface AuthSession {
  readonly username: string
  readonly csrf: string
}

const CALENDAR = {
  id: 'cal1',
  name: 'Calendar',
  color: '#3366cc',
  sortOrder: 0,
  isSubscribed: true,
  isVisible: true,
  isDefault: true,
  myRights: {
    mayReadFreeBusy: true,
    mayReadItems: true,
    mayWriteAll: true,
    mayWriteOwn: true,
    mayUpdatePrivate: true,
    mayRSVP: true,
    mayShare: false,
    mayDelete: true,
  },
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

const problem = (type: string, status: number, detail: string): Response =>
  json({ type, status, detail }, status, { 'content-type': 'application/problem+json' })

const COOKIE = 'haraka_session'
const WEBMAIL = 'https://harakamail.com/jmap/webmail'

export class JmapFake {
  readonly accounts = new Map<string, FakeAccount>()
  readonly sessions = new Map<string, AuthSession>()
  /** Every submission accepted, in order; recipients outside the fake are not delivered anywhere. */
  readonly outbox: { from: string; rcpt: string[]; subject: string; emailId: string }[] = []
  readonly #options: FakeOptions
  readonly #streams = new Set<EventStream>()
  /** Submissions held by HOLDFOR, by id: calling one releases it. */
  readonly held = new Map<string, () => void>()
  /** Fails the next N API or upload requests with 500. */
  failNext = 0
  /** The mail storage limit now (see {@link FakeOptions.quota}); a test may change it before a session starts. */
  quota: number | false | undefined

  constructor(options: FakeOptions = {}) {
    this.#options = options
    this.quota = options.quota
    for (const u of options.users ?? [
      { username: 'alice@example.com', password: 'alice-password', name: 'Alice Example' },
    ])
      this.accounts.set(
        u.username,
        Object.assign(new FakeAccount(u.username, u.password, u.name, this.#filesOptions(u.username, u.filesQuota)), {
          totp: u.totp,
          filesQuota: u.filesQuota,
        }),
      )
  }

  #filesOptions(username: string, own?: number): FilesOptions | undefined {
    const files = this.#options.files
    if (files === false) return undefined
    return {
      maxObjectsInGet: this.#options.maxObjectsInGet,
      maxObjectsInSet: this.#options.maxObjectsInSet,
      limit: () => {
        if (own !== undefined) return own
        if (files?.pool === 'separate') return files.limit ?? 2 ** 30
        if (this.quota === false) return null
        const mail = [...(this.accounts.get(username)?.emails.values() ?? [])].reduce((n, e) => n + e.size, 0)
        return (this.quota || 2 ** 30) - mail
      },
    }
  }

  account(username = 'alice@example.com'): FakeAccount {
    const a = this.accounts.get(username)
    if (a === undefined) throw new Error(`no user ${username}`)
    return a
  }

  /** Sends every held submission now, as the server does when HOLDFOR ends. */
  releaseHeld(): void {
    for (const [id, release] of this.held) {
      this.held.delete(id)
      release()
    }
  }

  /** Open event sources: a test delivers after the client listens. */
  get openStreams(): number {
    return this.#streams.size
  }

  close(): void {
    for (const s of this.#streams) s.close()
    this.#streams.clear()
  }

  handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url)
    const path = url.pathname
    if (path === '/auth/login' && req.method === 'POST') return this.#login(req)
    if (path === '/auth/session' && req.method === 'GET') {
      const s = this.#auth(req)
      return s === undefined
        ? problem('unauthenticated', 401, 'not signed in')
        : json({ username: s.username, csrfToken: s.csrf })
    }
    if (path === '/auth/logout' && req.method === 'POST') {
      const token = cookie(req, COOKIE)
      if (token !== undefined) this.sessions.delete(token)
      return json({}, 200, { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` })
    }
    const session = this.#auth(req)
    if (path === '/.well-known/jmap' || path.startsWith('/jmap')) {
      if (session === undefined) return problem('unauthenticated', 401, 'not signed in')
      const account = this.account(session.username)
      // Cookie auth: every state-changing request must carry the CSRF token (double submit).
      if (req.method === 'POST' && req.headers.get('x-csrf-token') !== session.csrf)
        return problem('forbidden', 403, 'missing or wrong CSRF token')
      if (path === '/.well-known/jmap' || path === '/jmap/session') return json(this.#session(account, url.origin))
      if (path === '/jmap/api' && req.method === 'POST') return this.#api(account, req)
      if (path.startsWith('/jmap/upload/') && req.method === 'POST') return this.#upload(account, req)
      if (path.startsWith('/jmap/download/') && req.method === 'GET') return this.#download(account, path, url)
      if (path === '/jmap/eventsource' && req.method === 'GET') return this.#eventSource(account, url)
    }
    return new Response('not found', { status: 404 })
  }

  async #login(req: Request): Promise<Response> {
    if (!(req.headers.get('content-type') ?? '').startsWith('application/json'))
      return problem('badRequest', 415, 'JSON only')
    const body = (await req.json()) as { username?: string; password?: string; totp?: string }
    const account = this.accounts.get(String(body.username ?? '').toLowerCase())
    if (account === undefined || account.password !== body.password)
      return problem('invalidCredentials', 401, 'wrong username or password')
    if (account.totp !== undefined && body.totp === undefined) return problem('totp-required', 401, 'second factor')
    if (account.totp !== undefined && body.totp !== account.totp)
      return problem('invalidCredentials', 401, 'wrong code')
    const token = randomBytes(24).toString('base64url')
    const csrf = randomBytes(24).toString('base64url')
    this.sessions.set(token, { username: account.username, csrf })
    const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : ''
    return json({ username: account.username, csrfToken: csrf }, 200, {
      'set-cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict${secure}`,
    })
  }

  #webmail(a: FakeAccount, name: string, args: Obj): Obj {
    const proxy = this.#options.imageProxy
    if (proxy === undefined) throw new MethodError('unknownMethod')
    if (name === 'ImageProxy/sign')
      return { accountId: a.id, urls: Object.fromEntries((args.urls as string[]).map((u) => [u, proxy.sign(u)])) }
    const oldState = String(a.webmailState)
    if (name === 'WebmailSettings/get') return { accountId: a.id, state: oldState, list: [a.webmail], notFound: [] }
    const patch = (args.update as Record<string, Obj> | undefined)?.singleton ?? {}
    const next: Obj = { ...a.webmail }
    for (const [path, value] of Object.entries(patch)) {
      // the one nested property: `appearance/<key>`, as a JMAP patch writes it (RFC 8620 §5.3)
      const [head, key] = path.split('/')
      if (key === undefined) next[head as string] = value
      else {
        const { [key]: _, ...rest } = next[head as string] as Obj
        next[head as string] = value === null ? rest : { ...rest, [key]: value }
      }
    }
    a.webmail = next
    a.webmailState += 1
    this.#push(a, { WebmailSettings: String(a.webmailState) })
    return { accountId: a.id, oldState, newState: String(a.webmailState), updated: { singleton: null } }
  }

  #auth(req: Request): AuthSession | undefined {
    const token = cookie(req, COOKIE)
    return token === undefined ? undefined : this.sessions.get(token)
  }

  #session(account: FakeAccount, origin: string): Obj {
    const caps: Obj = {
      'urn:ietf:params:jmap:core': {
        maxSizeUpload: 50_000_000,
        maxConcurrentUpload: 4,
        maxSizeRequest: 10_000_000,
        maxConcurrentRequests: 4,
        maxCallsInRequest: this.#options.maxCallsInRequest ?? 16,
        maxObjectsInGet: this.#options.maxObjectsInGet ?? 500,
        maxObjectsInSet: this.#options.maxObjectsInSet ?? 500,
        collationAlgorithms: ['i;ascii-casemap', 'i;unicode-casemap'],
      },
      'urn:ietf:params:jmap:mail': {},
      'urn:ietf:params:jmap:submission': {},
      ...(this.#options.vacation === false ? {} : { 'urn:ietf:params:jmap:vacationresponse': {} }),
      ...(this.quota === false ? {} : { 'urn:ietf:params:jmap:quota': {} }),
      'urn:ietf:params:jmap:contacts': {},
      ...(this.#options.calendar ? { 'urn:ietf:params:jmap:calendars': {} } : {}),
      ...(this.#options.snooze ? { [SNOOZE]: {} } : {}),
      ...(account.files === undefined ? {} : { 'urn:ietf:params:jmap:filenode': {} }),
      ...(this.#options.imageProxy
        ? {
            [WEBMAIL]: {
              authservIds: ['mail.example'],
              ...(this.#options.defaultLanguage ? { defaultLanguage: this.#options.defaultLanguage } : {}),
            },
          }
        : {}),
    }
    return {
      capabilities: caps,
      accounts: {
        [account.id]: {
          name: account.username,
          isPersonal: true,
          isReadOnly: false,
          accountCapabilities: {
            'urn:ietf:params:jmap:mail': {
              maxMailboxesPerEmail: null,
              maxMailboxDepth: 10,
              maxSizeMailboxName: 200,
              maxSizeAttachmentsPerEmail: 50_000_000,
              emailQuerySortOptions: ['receivedAt', 'sentAt', 'size', 'from', 'to', 'subject'],
              mayCreateTopLevelMailbox: true,
            },
            'urn:ietf:params:jmap:submission': {
              maxDelayedSend: this.#options.maxDelayedSend ?? 0,
              submissionExtensions: { FUTURERELEASE: [] },
            },
            ...(this.#options.vacation === false ? {} : { 'urn:ietf:params:jmap:vacationresponse': {} }),
            ...(this.#options.calendar ? { 'urn:ietf:params:jmap:calendars': {} } : {}),
            ...(this.#options.snooze ? { [SNOOZE]: { maxSnoozeSeconds: MAX_SNOOZE_SECONDS } } : {}),
            ...(account.files === undefined ? {} : { 'urn:ietf:params:jmap:filenode': FILENODE_CAPABILITY }),
          },
        },
      },
      primaryAccounts: Object.fromEntries(Object.keys(caps).map((k) => [k, account.id])),
      username: account.username,
      apiUrl: `${origin}/jmap/api`,
      downloadUrl: `${origin}/jmap/download/{accountId}/{blobId}/{name}?type={type}`,
      uploadUrl: `${origin}/jmap/upload/{accountId}/`,
      eventSourceUrl: `${origin}/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
      state: 's1',
    }
  }

  async #upload(account: FakeAccount, req: Request): Promise<Response> {
    if (this.failNext > 0) {
      this.failNext -= 1
      return problem('serverFail', 500, 'injected failure')
    }
    const data = new Uint8Array(await req.arrayBuffer())
    const type = req.headers.get('content-type') ?? 'application/octet-stream'
    const blobId = account.addBlob(data, type)
    return json({ accountId: account.id, blobId, type, size: data.length }, 201)
  }

  #download(account: FakeAccount, path: string, url: URL): Response {
    const [, , , accountId, blobId, name] = path.split('/')
    const blob = account.blobs.get(blobId ?? '')
    if (accountId !== account.id || blob === undefined) return new Response('not found', { status: 404 })
    return new Response(blob.data as Uint8Array<ArrayBuffer>, {
      headers: {
        'content-type': url.searchParams.get('type') || blob.type,
        'content-disposition': `attachment; filename*=UTF-8''${name ?? 'download'}`,
        'content-security-policy': "default-src 'none'; sandbox",
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, immutable, max-age=31536000',
      },
    })
  }

  #eventSource(account: FakeAccount, url: URL): Response {
    const types = new Set((url.searchParams.get('types') ?? '*').split(','))
    const ping = Number(url.searchParams.get('ping') ?? 0)
    const encoder = new TextEncoder()
    let entry: EventStream | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        entry = {
          account: account.id,
          types,
          send: (text) => controller.enqueue(encoder.encode(text)),
          close: () => {
            clearInterval(timer)
            try {
              controller.close()
            } catch {
              // already closed by the client
            }
          },
        }
        this.#streams.add(entry)
        controller.enqueue(encoder.encode(': connected\n\n'))
        if (ping > 0) timer = setInterval(() => entry?.send(`event: ping\ndata: {"interval":${ping}}\n\n`), ping * 1000)
      },
      cancel: () => {
        clearInterval(timer)
        if (entry !== undefined) this.#streams.delete(entry)
      },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
  }

  /** Sends a StateChange to every event source of the account (RFC 8620 §7.1). */
  notify(account: FakeAccount, before: Record<TypeName, number>): void {
    const changed: Record<string, string> = {}
    for (const t of TYPES) if (account.state[t] !== before[t]) changed[t] = String(account.state[t])
    // file usage is part of the Quota state (RFC 9425 §5)
    if (changed.FileNode !== undefined) changed.Quota = changed.FileNode
    if (Object.keys(changed).length === 0) return
    this.#push(account, changed)
  }

  #push(account: FakeAccount, changed: Record<string, string>): void {
    for (const s of this.#streams) {
      if (s.account !== account.id) continue
      const types = s.types.has('*')
        ? changed
        : Object.fromEntries(Object.entries(changed).filter(([k]) => s.types.has(k)))
      if (Object.keys(types).length === 0) continue
      s.send(`event: state\ndata: ${JSON.stringify({ '@type': 'StateChange', changed: { [account.id]: types } })}\n\n`)
    }
  }

  /** Wakes the snoozed messages that are due by the account's clock, and pushes the change. */
  wake(username = 'alice@example.com'): number {
    const account = this.account(username)
    const before = { ...account.state }
    const woken = wakeDue(account)
    this.notify(account, before)
    return woken
  }

  /** Delivers a message to a local account as if it came in over SMTP, and pushes the change. */
  deliver(
    username: string,
    email: Omit<FakeEmail, 'id' | 'blobId' | 'threadId' | 'size' | 'mailboxIds'> & { mailbox?: string },
  ): FakeEmail {
    const account = this.account(username)
    const before = { ...account.state }
    const { mailbox, ...rest } = email
    const created = account.insert({ ...rest, mailboxIds: { [account.role(mailbox ?? 'inbox').id]: true } })
    this.notify(account, before)
    return created
  }

  async #api(account: FakeAccount, req: Request): Promise<Response> {
    if (!(req.headers.get('content-type') ?? '').startsWith('application/json'))
      return problem('urn:ietf:params:jmap:error:notJSON', 400, 'Content-Type must be application/json')
    if (this.failNext > 0) {
      this.failNext -= 1
      return problem('serverFail', 500, 'injected failure')
    }
    let body: { using?: unknown; methodCalls?: unknown }
    try {
      body = (await req.json()) as typeof body
    } catch {
      return problem('urn:ietf:params:jmap:error:notJSON', 400, 'not JSON')
    }
    if (!Array.isArray(body.using) || !Array.isArray(body.methodCalls))
      return problem('urn:ietf:params:jmap:error:notRequest', 400, 'not a Request object')
    const max = this.#options.maxCallsInRequest ?? 16
    if (body.methodCalls.length > max)
      return problem('urn:ietf:params:jmap:error:limit', 400, `maxCallsInRequest is ${max}`)
    const before = { ...account.state }
    const responses: [string, Obj, string][] = []
    const created = new Map<string, string>()
    for (const [name, rawArgs, callId] of body.methodCalls as [string, Obj, string][]) {
      try {
        const args = resolveRefs(rawArgs, responses)
        if (!name.startsWith('Core/') && args.accountId !== account.id) throw new MethodError('accountNotFound')
        for (const r of this.#method(account, name, args, created)) responses.push([r[0], r[1], callId])
      } catch (err) {
        if (err instanceof MethodError)
          responses.push(['error', { type: err.type, description: err.message, ...err.extra }, callId])
        else responses.push(['error', { type: 'serverFail', description: String(err) }, callId])
      }
    }
    this.notify(account, before)
    return json({ methodResponses: responses, sessionState: 's1', createdIds: Object.fromEntries(created) })
  }

  #method(a: FakeAccount, name: string, args: Obj, created: Map<string, string>): [string, Obj][] {
    switch (name) {
      case 'Core/echo':
        return [[name, args]]
      case 'Mailbox/get':
        return [
          [
            name,
            get(
              a,
              'Mailbox',
              args,
              [...a.mailboxes.values()].map((m) => mailboxView(a, m)),
            ),
          ],
        ]
      case 'Mailbox/changes':
        return [[name, changes(a, 'Mailbox', args)]]
      case 'Mailbox/query':
        return [
          [
            name,
            {
              accountId: a.id,
              queryState: String(a.state.Mailbox),
              canCalculateChanges: false,
              position: 0,
              ids: [...a.mailboxes.values()]
                .sort((x, y) => x.sortOrder - y.sortOrder || x.name.localeCompare(y.name))
                .map((m) => m.id),
            },
          ],
        ]
      case 'Mailbox/set':
        return [[name, this.#mailboxSet(a, args, created)]]
      case 'Thread/get':
        return [[name, threadGet(a, args)]]
      case 'Thread/changes':
        return [[name, changes(a, 'Thread', args)]]
      case 'Email/get':
        return [[name, emailGet(a, args)]]
      case 'Email/changes':
        return [[name, changes(a, 'Email', args)]]
      case 'Email/query': {
        const max = this.#options.maxObjectsInGet ?? 500
        return [[name, emailQuery(a, { ...args, limit: Math.min(Number(args.limit ?? max), max) })]]
      }
      case 'Email/queryChanges':
        return [[name, emailQueryChanges(a, args)]]
      case 'Email/set':
        if (Object.keys(args.update ?? {}).length > (this.#options.maxObjectsInSet ?? 500))
          throw new MethodError('requestTooLarge')
        return [[name, emailSet(a, args, created)]]
      case 'SearchSnippet/get':
        return [[name, snippets(a, args)]]
      case 'Identity/get':
        return [[name, get(a, 'Identity', args, [...a.identities.values()])]]
      case 'Identity/set':
        return [[name, identitySet(a, args)]]
      case 'VacationResponse/get':
        if (this.#options.vacation === false) throw new MethodError('unknownMethod')
        return [[name, get(a, 'VacationResponse', args, [a.vacation])]]
      case 'VacationResponse/set':
        if (this.#options.vacation === false) throw new MethodError('unknownMethod')
        return [[name, vacationSet(a, args)]]
      case 'WebmailSettings/get':
      case 'WebmailSettings/set':
      case 'ImageProxy/sign':
        return [[name, this.#webmail(a, name, args)]]
      case 'EmailSubmission/set':
        return this.#submissionSet(a, args, created)
      case 'Quota/get': {
        const mail = [...a.emails.values()].reduce((n, e) => n + e.size, 0)
        const pool =
          a.filesQuota === undefined && (this.#options.files === false || this.#options.files?.pool !== 'separate')
        const shared = a.files !== undefined && pool
        const quota = {
          id: 'q1',
          resourceType: 'octets',
          used: mail + (shared ? (a.files?.used ?? 0) : 0),
          hardLimit: this.quota || 2 ** 30,
          scope: 'account',
          name: shared ? 'Storage' : 'Mail storage',
          types: shared ? ['Email', 'FileNode'] : ['Email'],
          warnLimit: null,
          softLimit: null,
          description: null,
        }
        const count = {
          ...quota,
          id: 'q2',
          resourceType: 'count',
          used: a.emails.size,
          hardLimit: 100_000,
          name: 'Messages',
        }
        const files =
          a.files === undefined || shared
            ? []
            : [
                {
                  ...quota,
                  id: 'files-octets',
                  used: a.files.used,
                  hardLimit: a.files.limit,
                  name: 'File storage',
                  types: ['FileNode'],
                },
              ]
        return [
          [name, { accountId: a.id, state: String(a.state.FileNode), list: [quota, count, ...files], notFound: [] }],
        ]
      }
      case 'FileNode/get':
      case 'FileNode/changes':
      case 'FileNode/set':
      case 'FileNode/copy':
      case 'FileNode/query':
      case 'FileNode/queryChanges':
        if (a.files === undefined) throw new MethodError('unknownMethod', name)
        return [[name, a.files.method(name, args, created)]]
      case 'Calendar/get':
      case 'CalendarEvent/get':
      case 'CalendarEvent/query': {
        if (!this.#options.calendar) throw new MethodError('unknownMethod', name)
        if (name === 'CalendarEvent/query')
          return [[name, { accountId: a.id, queryState: '0', canCalculateChanges: false, position: 0, ids: [] }]]
        const list = name === 'Calendar/get' ? [CALENDAR] : []
        return [[name, { accountId: a.id, state: '0', list, notFound: [] }]]
      }
      case 'ContactCard/get':
        return [[name, get(a, 'Mailbox', args, a.cards)]]
      case 'ContactCard/query': {
        const email = String((args.filter as Obj | undefined)?.email ?? '').toLowerCase()
        const ids = a.cards
          .filter((c) =>
            Object.values(c.emails as Record<string, { address: string }>).some((x) => x.address.includes(email)),
          )
          .map((c) => c.id)
        return [[name, { accountId: a.id, queryState: '0', canCalculateChanges: false, position: 0, ids }]]
      }
      case 'EmailSubmission/query': {
        const status = (args.filter as Obj | undefined)?.undoStatus
        const ids = [...a.submissions.values()]
          .filter((x) => status === undefined || x.undoStatus === status)
          .sort((x, y) => String(x.sendAt).localeCompare(String(y.sendAt)))
          .map((x) => String(x.id))
        return [
          [
            name,
            {
              accountId: a.id,
              queryState: String(a.state.EmailSubmission),
              canCalculateChanges: false,
              position: 0,
              ids,
            },
          ],
        ]
      }
      case 'EmailSubmission/get':
        return [[name, get(a, 'EmailSubmission', args, [...a.submissions.values()])]]
      default:
        throw new MethodError('unknownMethod', name)
    }
  }

  #mailboxSet(a: FakeAccount, args: Obj, created: Map<string, string>): Obj {
    checkState(a, 'Mailbox', args)
    const oldState = String(a.state.Mailbox)
    const res: Obj = {
      accountId: a.id,
      oldState,
      created: {},
      updated: {},
      destroyed: [],
      notCreated: {},
      notUpdated: {},
      notDestroyed: {},
    }
    for (const [cid, raw] of Object.entries((args.create ?? {}) as Record<string, Obj>)) {
      const name = String(raw.name ?? '').trim()
      if (name === '') {
        ;(res.notCreated as Obj)[cid] = { type: 'invalidProperties', properties: ['name'] }
        continue
      }
      const parentId = (raw.parentId as string | null) ?? null
      if ([...a.mailboxes.values()].some((m) => m.parentId === parentId && m.name === name)) {
        ;(res.notCreated as Obj)[cid] = { type: 'alreadyExists' }
        continue
      }
      const id = a.newId('m')
      a.mailboxes.set(id, {
        id,
        name,
        parentId,
        role: (raw.role as string | undefined) ?? null,
        sortOrder: Number(raw.sortOrder ?? 10),
        isSubscribed: true,
      })
      created.set(cid, id)
      a.bump('Mailbox', id, 'created')
      ;(res.created as Obj)[cid] = { id, ...mailboxView(a, a.mailboxes.get(id) as FakeMailbox) }
    }
    for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Obj>)) {
      const m = a.mailboxes.get(id)
      if (m === undefined) {
        ;(res.notUpdated as Obj)[id] = { type: 'notFound' }
        continue
      }
      if (typeof patch.name === 'string') m.name = patch.name
      if (patch.parentId !== undefined) m.parentId = patch.parentId as string | null
      if (typeof patch.sortOrder === 'number') m.sortOrder = patch.sortOrder
      if (typeof patch.isSubscribed === 'boolean') m.isSubscribed = patch.isSubscribed
      if (patch.role !== undefined) m.role = patch.role as string | null
      a.bump('Mailbox', id, 'updated')
      ;(res.updated as Obj)[id] = null
    }
    for (const id of (args.destroy ?? []) as string[]) {
      const m = a.mailboxes.get(id)
      if (m === undefined) {
        ;(res.notDestroyed as Obj)[id] = { type: 'notFound' }
        continue
      }
      const inside = [...a.emails.values()].filter((e) => id in e.mailboxIds)
      if (m.role !== null) {
        ;(res.notDestroyed as Obj)[id] = { type: 'forbidden', description: 'role mailbox' }
        continue
      }
      if (inside.length && args.onDestroyRemoveEmails !== true) {
        ;(res.notDestroyed as Obj)[id] = { type: 'mailboxHasEmail' }
        continue
      }
      for (const e of inside) {
        delete e.mailboxIds[id]
        if (Object.keys(e.mailboxIds).length === 0) a.destroyEmail(e.id)
        else a.bump('Email', e.id, 'updated')
      }
      a.mailboxes.delete(id)
      a.bump('Mailbox', id, 'destroyed')
      ;(res.destroyed as string[]).push(id)
    }
    res.newState = String(a.state.Mailbox)
    return res
  }

  #submissionSet(a: FakeAccount, args: Obj, created: Map<string, string>): [string, Obj][] {
    const res: Obj = { accountId: a.id, oldState: String(a.state.EmailSubmission), created: {}, notCreated: {} }
    const done = new Map<string, string>()
    for (const [cid, raw] of Object.entries((args.create ?? {}) as Record<string, Obj>)) {
      const emailId = resolveId(String(raw.emailId ?? ''), created)
      const email = a.emails.get(emailId)
      const identity = a.identities.get(String(raw.identityId ?? ''))
      if (email === undefined || identity === undefined) {
        ;(res.notCreated as Obj)[cid] = {
          type: email === undefined ? 'invalidEmail' : 'invalidProperties',
          properties: [email === undefined ? 'emailId' : 'identityId'],
        }
        continue
      }
      const envelope = raw.envelope as { mailFrom: { email: string }; rcptTo: { email: string }[] } | undefined
      const rcpt = envelope?.rcptTo.map((r) => r.email) ?? [...email.to, ...email.cc, ...email.bcc].map((x) => x.email)
      if (rcpt.length === 0) {
        ;(res.notCreated as Obj)[cid] = { type: 'noRecipients' }
        continue
      }
      const id = a.newId('s')
      const sub: Obj = {
        id,
        identityId: identity.id,
        emailId,
        threadId: email.threadId,
        envelope: envelope ?? null,
        sendAt: new Date().toISOString(),
        undoStatus: 'final',
        deliveryStatus: null,
      }
      a.submissions.set(id, sub)
      a.bump('EmailSubmission', id, 'created')
      done.set(cid, id)
      created.set(cid, id)
      const holdParams = (envelope?.mailFrom as { parameters?: Record<string, string> | null } | undefined)?.parameters
      const hold = holdParams?.HOLDUNTIL
        ? (Date.parse(holdParams.HOLDUNTIL) - Date.now()) / 1000
        : Number(holdParams?.HOLDFOR ?? 0)
      const release = (): void => {
        this.outbox.push({ from: String(identity.email), rcpt, subject: email.subject, emailId })
        for (const r of rcpt) {
          const target = this.accounts.get(r.toLowerCase())
          if (target === undefined) continue
          const before = { ...target.state }
          target.insert({
            ...structuredClone(email),
            bcc: [],
            keywords: {},
            receivedAt: new Date().toISOString(),
            mailboxIds: { [target.role('inbox').id]: true },
          })
          if (target !== a) this.notify(target, before)
        }
      }
      if (hold > 0 && (this.#options.maxDelayedSend ?? 0) > 0) {
        // RFC 4865 HOLDFOR: kept until released (`releaseHeld`) or canceled.
        sub.undoStatus = 'pending'
        sub.sendAt = new Date(Date.now() + hold * 1000).toISOString()
        this.held.set(id, release)
      } else release()
      ;(res.created as Obj)[cid] = { id, sendAt: sub.sendAt, undoStatus: sub.undoStatus }
    }
    for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Obj>)) {
      const sub = a.submissions.get(id) as Obj | undefined
      ;(res.updated as Obj) ??= {}
      ;(res.notUpdated as Obj) ??= {}
      if (sub === undefined) (res.notUpdated as Obj)[id] = { type: 'notFound' }
      else if (patch.undoStatus !== 'canceled') (res.notUpdated as Obj)[id] = { type: 'invalidProperties' }
      else if (!this.held.has(id)) (res.notUpdated as Obj)[id] = { type: 'cannotUnsend' }
      else {
        this.held.delete(id)
        sub.undoStatus = 'canceled'
        a.bump('EmailSubmission', id, 'updated')
        ;(res.updated as Obj)[id] = null
      }
    }
    res.newState = String(a.state.EmailSubmission)
    const out: [string, Obj][] = [['EmailSubmission/set', res]]
    const update = args.onSuccessUpdateEmail as Record<string, Obj> | undefined
    const destroy = args.onSuccessDestroyEmail as string[] | undefined
    if (update !== undefined || destroy !== undefined) {
      const emailUpdate: Record<string, Obj> = {}
      for (const [ref, patch] of Object.entries(update ?? {})) {
        const subId = ref.startsWith('#') ? done.get(ref.slice(1)) : ref
        const sub = subId === undefined ? undefined : a.submissions.get(subId)
        if (sub !== undefined) emailUpdate[String(sub.emailId)] = patch
      }
      const emailDestroy = (destroy ?? []).flatMap((ref) => {
        const subId = ref.startsWith('#') ? done.get(ref.slice(1)) : ref
        const sub = subId === undefined ? undefined : a.submissions.get(subId)
        return sub === undefined ? [] : [String(sub.emailId)]
      })
      out.push(['Email/set', emailSet(a, { accountId: a.id, update: emailUpdate, destroy: emailDestroy }, created)])
    }
    return out
  }
}

function cookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return v.join('=')
  }
  return undefined
}

const resolveId = (id: string, created: Map<string, string>): string =>
  id.startsWith('#') ? (created.get(id.slice(1)) ?? id) : id

/** RFC 8620 §3.7: `#name` arguments are result references, evaluated as JSON pointers with `*`. */
function resolveRefs(args: Obj, responses: [string, Obj, string][]): Obj {
  const out: Obj = {}
  for (const [k, v] of Object.entries(args)) {
    if (!k.startsWith('#')) {
      out[k] = v
      continue
    }
    const ref = v as { resultOf: string; name: string; path: string }
    const target = responses.find(([n, , id]) => id === ref.resultOf && n === ref.name)
    if (target === undefined) throw new MethodError('invalidResultReference', `no ${ref.name} result ${ref.resultOf}`)
    out[k.slice(1)] = pointer(target[1], ref.path)
  }
  return out
}

function pointer(value: unknown, path: string): unknown {
  const parts = path
    .split('/')
    .slice(1)
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
  let current: unknown = value
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] as string
    if (p === '*' && Array.isArray(current)) {
      const rest = `/${parts.slice(i + 1).join('/')}`
      return current.flatMap((item) => {
        const r = i + 1 < parts.length ? pointer(item, rest) : item
        return Array.isArray(r) ? r : [r]
      })
    }
    if (current === null || typeof current !== 'object' || !(p in current))
      throw new MethodError('invalidResultReference', path)
    current = (current as Obj)[p]
  }
  return current
}

function checkState(a: FakeAccount, type: TypeName, args: Obj): void {
  if (args.ifInState !== undefined && args.ifInState !== String(a.state[type])) throw new MethodError('stateMismatch')
}

function pick(obj: Obj, properties: unknown): Obj {
  if (!Array.isArray(properties)) return obj
  const out: Obj = { id: obj.id }
  for (const p of properties as string[]) if (p in obj) out[p] = obj[p]
  return out
}

function get(a: FakeAccount, type: TypeName, args: Obj, all: Obj[]): Obj {
  const ids = args.ids as string[] | null | undefined
  const byId = new Map(all.map((o) => [String(o.id), o]))
  if (Array.isArray(ids) && ids.length > 500) throw new MethodError('requestTooLarge')
  const list = ids == null ? all : ids.flatMap((id) => (byId.has(id) ? [byId.get(id) as Obj] : []))
  return {
    accountId: a.id,
    state: String(a.state[type]),
    list: list.map((o) => pick(o, args.properties)),
    notFound: ids == null ? [] : ids.filter((id) => !byId.has(id)),
  }
}

function changes(a: FakeAccount, type: TypeName, args: Obj): Obj {
  const w = windowChanges(a.changes[type], a.state[type], args)
  return {
    accountId: a.id,
    oldState: w.oldState,
    newState: w.newState,
    hasMoreChanges: w.hasMoreChanges,
    created: w.created,
    updated: w.updated,
    destroyed: w.destroyed,
    ...(type === 'Mailbox'
      ? {
          updatedProperties:
            w.countsOnly && w.updated.length && !w.created.length && !w.destroyed.length
              ? ['totalEmails', 'unreadEmails', 'totalThreads', 'unreadThreads']
              : null,
        }
      : {}),
  }
}

function threadGet(a: FakeAccount, args: Obj): Obj {
  const index = new Map<string, FakeEmail[]>()
  for (const e of a.emails.values()) {
    const list = index.get(e.threadId)
    if (list === undefined) index.set(e.threadId, [e])
    else list.push(e)
  }
  const all = [...index].map(([id, list]) => ({
    id,
    emailIds: list.sort((x, y) => x.receivedAt.localeCompare(y.receivedAt)).map((e) => e.id),
  }))
  return get(a, 'Thread', args, all)
}

function mailboxView(a: FakeAccount, m: FakeMailbox): Obj {
  const inside = [...a.emails.values()].filter((e) => m.id in e.mailboxIds)
  const unread = inside.filter((e) => !e.keywords.$seen)
  return {
    ...m,
    totalEmails: inside.length,
    unreadEmails: unread.length,
    totalThreads: new Set(inside.map((e) => e.threadId)).size,
    unreadThreads: new Set(unread.map((e) => e.threadId)).size,
    myRights: {
      mayReadItems: true,
      mayAddItems: true,
      mayRemoveItems: true,
      maySetSeen: m.maySetSeen ?? true,
      maySetKeywords: true,
      mayCreateChild: true,
      mayRename: m.role === null,
      mayDelete: m.role === null,
      maySubmit: true,
    },
  }
}

function preview(e: FakeEmail): string {
  const text = e.text ?? (e.html ?? '').replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ')
  return text.replace(/\s+/g, ' ').trim().slice(0, 256)
}

const BODY_PROPS = ['partId', 'blobId', 'size', 'name', 'type', 'charset', 'disposition', 'cid']

function parts(
  a: FakeAccount,
  e: FakeEmail,
): { text: Obj[]; html: Obj[]; attachments: Obj[]; values: Record<string, string> } {
  const values: Record<string, string> = {}
  const text: Obj[] = []
  const html: Obj[] = []
  const enc = new TextEncoder()
  if (e.text !== null) {
    values['1'] = e.text
    text.push({
      partId: '1',
      blobId: `${e.blobId}.1`,
      size: enc.encode(e.text).length,
      name: null,
      type: 'text/plain',
      charset: 'utf-8',
      disposition: null,
      cid: null,
    })
  }
  if (e.html !== null) {
    values['2'] = e.html
    html.push({
      partId: '2',
      blobId: `${e.blobId}.2`,
      size: enc.encode(e.html).length,
      name: null,
      type: 'text/html',
      charset: 'utf-8',
      disposition: null,
      cid: null,
    })
  }
  if (text.length === 0) text.push(...html)
  if (html.length === 0) html.push(...text)
  const attachments = e.attachments.map((x, i) => ({
    partId: String(3 + i),
    blobId: x.blobId,
    size: x.size,
    name: x.name,
    type: x.type,
    charset: null,
    disposition: x.disposition,
    cid: x.cid,
  }))
  void a
  return { text, html, attachments, values }
}

const DEFAULT_EMAIL_PROPS = [
  'id',
  'blobId',
  'threadId',
  'mailboxIds',
  'keywords',
  'size',
  'receivedAt',
  'messageId',
  'inReplyTo',
  'references',
  'sender',
  'from',
  'to',
  'cc',
  'bcc',
  'replyTo',
  'subject',
  'sentAt',
  'hasAttachment',
  'preview',
  'bodyValues',
  'textBody',
  'htmlBody',
  'attachments',
]

function emailGet(a: FakeAccount, args: Obj): Obj {
  const ids = args.ids as string[] | null | undefined
  if (Array.isArray(ids) && ids.length > 500) throw new MethodError('requestTooLarge')
  const props = (args.properties as string[] | undefined) ?? DEFAULT_EMAIL_PROPS
  const bodyProps = (args.bodyProperties as string[] | undefined) ?? BODY_PROPS
  const maxBytes = Number(args.maxBodyValueBytes ?? 0)
  const list: Obj[] = []
  const notFound: string[] = []
  for (const id of ids ?? [...a.emails.keys()]) {
    const e = a.emails.get(id)
    if (e === undefined) {
      notFound.push(id)
      continue
    }
    const p = parts(a, e)
    const fetchIds = new Set<string>()
    if (args.fetchAllBodyValues === true) for (const x of [...p.text, ...p.html]) fetchIds.add(String(x.partId))
    if (args.fetchTextBodyValues === true) for (const x of p.text) fetchIds.add(String(x.partId))
    if (args.fetchHTMLBodyValues === true) for (const x of p.html) fetchIds.add(String(x.partId))
    const bodyValues: Obj = {}
    for (const pid of fetchIds) {
      const v = p.values[pid] as string
      const cut = maxBytes > 0 && v.length > maxBytes
      bodyValues[pid] = { value: cut ? v.slice(0, maxBytes) : v, isEncodingProblem: false, isTruncated: cut }
    }
    const view: Obj = {
      ...e,
      snoozed: snoozedView(e),
      sender: null,
      hasAttachment: e.attachments.some((x) => x.disposition !== 'inline'),
      preview: preview(e),
      'header:Authentication-Results:all': e.authResults ?? [],
      'header:Received:all': e.received ?? [],
      bodyValues,
      textBody: p.text.map((x) => pick(x, ['id', ...bodyProps])).map(stripId),
      htmlBody: p.html.map((x) => pick(x, ['id', ...bodyProps])).map(stripId),
      attachments: p.attachments.map((x) => pick(x, ['id', ...bodyProps])).map(stripId),
    }
    const out: Obj = { id: e.id }
    for (const k of props) if (k in view) out[k] = view[k]
    list.push(out)
  }
  return { accountId: a.id, state: String(a.state.Email), list, notFound }
}

const stripId = (o: Obj): Obj => {
  const { id: _, ...rest } = o
  return rest
}

function matchText(hay: string | null | undefined, needle: string): boolean {
  return (hay ?? '').toLowerCase().includes(needle.toLowerCase())
}

const addrText = (list: Addr[]): string => list.map((x) => `${x.name ?? ''} <${x.email}>`).join(', ')

function matches(e: FakeEmail, f: Obj): boolean {
  if ('operator' in f) {
    const conds = f.conditions as Obj[]
    if (f.operator === 'AND') return conds.every((c) => matches(e, c))
    if (f.operator === 'OR') return conds.some((c) => matches(e, c))
    return !conds.some((c) => matches(e, c))
  }
  for (const [k, v] of Object.entries(f)) {
    const ok = (() => {
      switch (k) {
        case 'inMailbox':
          return String(v) in e.mailboxIds
        case 'inMailboxOtherThan':
          return Object.keys(e.mailboxIds).some((m) => !(v as string[]).includes(m))
        case 'before':
          return e.receivedAt < String(v)
        case 'after':
          return e.receivedAt >= String(v)
        case 'minSize':
          return e.size >= Number(v)
        case 'maxSize':
          return e.size < Number(v)
        case 'hasKeyword':
          return String(v) in e.keywords
        case 'notKeyword':
          return !(String(v) in e.keywords)
        case 'hasAttachment':
          return e.attachments.some((x) => x.disposition !== 'inline') === v
        case 'from':
          return matchText(addrText(e.from), String(v))
        case 'to':
          return matchText(addrText(e.to), String(v))
        case 'cc':
          return matchText(addrText(e.cc), String(v))
        case 'bcc':
          return matchText(addrText(e.bcc), String(v))
        case 'subject':
          return matchText(e.subject, String(v))
        case 'body':
          return matchText(preview(e), String(v)) || matchText(e.text, String(v))
        case 'text':
          return [addrText(e.from), addrText(e.to), addrText(e.cc), e.subject, e.text, preview(e)].some((h) =>
            matchText(h, String(v)),
          )
        default:
          throw new MethodError('unsupportedFilter', k)
      }
    })()
    if (!ok) return false
  }
  return true
}

function sortEmails(list: FakeEmail[], sort: Obj[] | undefined): FakeEmail[] {
  const comparators = sort?.length ? sort : [{ property: 'receivedAt', isAscending: false }]
  const key = (e: FakeEmail, p: string): string | number => {
    if (p === 'size') return e.size
    if (p === 'from') return (e.from[0]?.name ?? e.from[0]?.email ?? '').toLowerCase()
    if (p === 'to') return (e.to[0]?.name ?? e.to[0]?.email ?? '').toLowerCase()
    if (p === 'subject') return e.subject.toLowerCase().replace(/^((re|fwd?):\s*)+/i, '')
    if (p === 'sentAt') return e.sentAt
    if (p === 'receivedAt') return e.receivedAt
    throw new MethodError('unsupportedSort', p)
  }
  return [...list].sort((x, y) => {
    for (const c of comparators) {
      const p = String(c.property)
      const a = key(x, p)
      const b = key(y, p)
      if (a < b) return c.isAscending === false ? 1 : -1
      if (a > b) return c.isAscending === false ? -1 : 1
    }
    return x.id < y.id ? 1 : -1
  })
}

function runQuery(a: FakeAccount, args: Obj): string[] {
  const filter = args.filter as Obj | null | undefined
  let list = [...a.emails.values()].filter((e) => filter == null || matches(e, filter))
  list = sortEmails(list, args.sort as Obj[] | undefined)
  if (args.collapseThreads === true) {
    const seen = new Set<string>()
    list = list.filter((e) => {
      if (seen.has(e.threadId)) return false
      seen.add(e.threadId)
      return true
    })
  }
  return list.map((e) => e.id)
}

const queryKey = (args: Obj): string =>
  JSON.stringify([args.filter ?? null, args.sort ?? null, args.collapseThreads === true])

function emailQuery(a: FakeAccount, args: Obj): Obj {
  const ids = runQuery(a, args)
  a.querySnapshots.set(`${queryKey(args)}@${a.state.Email}`, ids)
  let position = Number(args.position ?? 0)
  if (typeof args.anchor === 'string') {
    const i = ids.indexOf(args.anchor)
    if (i === -1) throw new MethodError('anchorNotFound')
    position = Math.max(0, i + Number(args.anchorOffset ?? 0))
  } else if (position < 0) position = Math.max(0, ids.length + position)
  const limit = typeof args.limit === 'number' ? args.limit : ids.length
  return {
    accountId: a.id,
    queryState: String(a.state.Email),
    canCalculateChanges: true,
    position,
    ids: ids.slice(position, position + limit),
    ...(args.calculateTotal === true ? { total: ids.length } : {}),
    limit,
  }
}

function emailQueryChanges(a: FakeAccount, args: Obj): Obj {
  const old = a.querySnapshots.get(`${queryKey(args)}@${String(args.sinceQueryState)}`)
  if (old === undefined) throw new MethodError('cannotCalculateChanges')
  const now = runQuery(a, args)
  a.querySnapshots.set(`${queryKey(args)}@${a.state.Email}`, now)
  const since = Number(args.sinceQueryState)
  const touched = new Set(a.changes.Email.filter((c) => c.state > since).map((c) => c.id))
  const nowSet = new Set(now)
  const oldSet = new Set(old)
  const removed = old.filter((id) => !nowSet.has(id) || touched.has(id))
  const gone = new Set(removed)
  const survivors = old.filter((id) => !gone.has(id))
  const kept = now.filter((id) => oldSet.has(id) && !gone.has(id))
  const stable = survivors.length === kept.length && survivors.every((id, i) => kept[i] === id)
  const finalRemoved = stable ? removed : old
  const finalGone = new Set(finalRemoved)
  const added = now.flatMap((id, index) => (!oldSet.has(id) || finalGone.has(id) ? [{ id, index }] : []))
  return {
    accountId: a.id,
    oldQueryState: String(args.sinceQueryState),
    newQueryState: String(a.state.Email),
    total: now.length,
    removed: finalRemoved,
    added,
  }
}

function applyPatch(e: FakeEmail, patch: Obj): string | undefined {
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'keywords') e.keywords = { ...(v as Record<string, true>) }
    else if (k === 'mailboxIds') e.mailboxIds = { ...(v as Record<string, true>) }
    else if (k.startsWith('keywords/')) {
      const kw = k.slice(9)
      if (v === true) e.keywords[kw] = true
      else delete e.keywords[kw]
    } else if (k.startsWith('mailboxIds/')) {
      const m = k.slice(11)
      if (v === true) e.mailboxIds[m] = true
      else delete e.mailboxIds[m]
    } else return k
  }
  return undefined
}

function emailSet(a: FakeAccount, args: Obj, created: Map<string, string>): Obj {
  checkState(a, 'Email', args)
  const res: Obj = {
    accountId: a.id,
    oldState: String(a.state.Email),
    created: {},
    updated: {},
    destroyed: [],
    notCreated: {},
    notUpdated: {},
    notDestroyed: {},
  }
  for (const [cid, raw] of Object.entries((args.create ?? {}) as Record<string, Obj>)) {
    const mailboxIds = resolveMap((raw.mailboxIds ?? {}) as Record<string, true>, created)
    if (Object.keys(mailboxIds).length === 0 || Object.keys(mailboxIds).some((m) => !a.mailboxes.has(m))) {
      ;(res.notCreated as Obj)[cid] = { type: 'invalidProperties', properties: ['mailboxIds'] }
      continue
    }
    const values = (raw.bodyValues ?? {}) as Record<string, { value: string }>
    const partValue = (list: unknown, type: string): string | null => {
      const p = (list as { partId: string; type: string }[] | undefined)?.find((x) => x.type === type)
      return p === undefined ? null : (values[p.partId]?.value ?? '')
    }
    const atts = ((raw.attachments ?? []) as Obj[]).map((x) => ({
      blobId: String(x.blobId),
      type: String(x.type ?? 'application/octet-stream'),
      name: String(x.name ?? 'attachment'),
      cid: (x.cid as string | undefined) ?? null,
      disposition: String(x.disposition ?? 'attachment'),
    }))
    const missing = atts.find((x) => !a.blobs.has(x.blobId))
    if (missing !== undefined) {
      ;(res.notCreated as Obj)[cid] = { type: 'blobNotFound', notFound: [missing.blobId] }
      continue
    }
    const now = new Date().toISOString()
    const email = a.insert({
      mailboxIds,
      keywords: { ...((raw.keywords ?? {}) as Record<string, true>) },
      receivedAt: String(raw.receivedAt ?? now),
      sentAt: String(raw.sentAt ?? now),
      messageId: (raw.messageId as string[] | undefined) ?? [`${randomUUID()}@fake.example`],
      inReplyTo: (raw.inReplyTo as string[] | undefined) ?? null,
      references: (raw.references as string[] | undefined) ?? null,
      from: (raw.from as Addr[] | undefined) ?? [],
      to: (raw.to as Addr[] | undefined) ?? [],
      cc: (raw.cc as Addr[] | undefined) ?? [],
      bcc: (raw.bcc as Addr[] | undefined) ?? [],
      replyTo: (raw.replyTo as Addr[] | undefined) ?? null,
      subject: String(raw.subject ?? ''),
      text: partValue(raw.textBody, 'text/plain'),
      html: partValue(raw.htmlBody, 'text/html'),
      attachments: atts.map((x) => ({ ...x, size: a.blobs.get(x.blobId)?.data.length ?? 0 })),
    })
    created.set(cid, email.id)
    ;(res.created as Obj)[cid] = { id: email.id, blobId: email.blobId, threadId: email.threadId, size: email.size }
  }
  for (const [rawId, patch] of Object.entries((args.update ?? {}) as Record<string, Obj>)) {
    const id = resolveId(rawId, created)
    const e = a.emails.get(id)
    if (e === undefined) {
      ;(res.notUpdated as Obj)[rawId] = { type: 'notFound' }
      continue
    }
    if (a.locked.has(id)) {
      ;(res.notUpdated as Obj)[rawId] = { type: 'forbidden' }
      continue
    }
    const before = JSON.stringify([e.keywords, e.mailboxIds, e.snoozed])
    const oldBoxes = Object.keys(e.mailboxIds)
    const copy = structuredClone(e)
    const { snoozed: snoozing, ...plain } = patch
    const refused = 'snoozed' in patch ? snoozeUpdate(a, copy, snoozing as Obj | null) : null
    if (refused !== null) {
      ;(res.notUpdated as Obj)[rawId] = refused
      continue
    }
    const bad = applyPatch(copy, resolvePatch(plain, created))
    if (bad !== undefined || Object.keys(copy.mailboxIds).length === 0) {
      ;(res.notUpdated as Obj)[rawId] = { type: 'invalidProperties', properties: [bad ?? 'mailboxIds'] }
      continue
    }
    e.keywords = copy.keywords
    e.mailboxIds = copy.mailboxIds
    if (copy.snoozed === undefined) delete e.snoozed
    else e.snoozed = copy.snoozed
    ;(res.updated as Obj)[rawId] = null
    if (JSON.stringify([e.keywords, e.mailboxIds, e.snoozed]) === before) continue
    a.bump('Email', id, 'updated')
    for (const m of new Set([...oldBoxes, ...Object.keys(e.mailboxIds)])) a.bump('Mailbox', m, 'updated', true)
  }
  for (const rawId of (args.destroy ?? []) as string[]) {
    const id = resolveId(rawId, created)
    if (!a.emails.has(id)) {
      ;(res.notDestroyed as Obj)[rawId] = { type: 'notFound' }
      continue
    }
    a.destroyEmail(id)
    ;(res.destroyed as string[]).push(rawId)
  }
  res.newState = String(a.state.Email)
  return res
}

function resolveMap(m: Record<string, true>, created: Map<string, string>): Record<string, true> {
  return Object.fromEntries(Object.keys(m).map((k) => [resolveId(k, created), true]))
}

function resolvePatch(patch: Obj, created: Map<string, string>): Obj {
  return Object.fromEntries(
    Object.entries(patch).map(([k, v]) => {
      if (k.startsWith('mailboxIds/#')) return [`mailboxIds/${resolveId(k.slice(11), created)}`, v]
      if (k === 'mailboxIds') return [k, resolveMap(v as Record<string, true>, created)]
      return [k, v]
    }),
  )
}

function identitySet(a: FakeAccount, args: Obj): Obj {
  const res: Obj = {
    accountId: a.id,
    oldState: String(a.state.Identity),
    created: {},
    updated: {},
    destroyed: [],
    notCreated: {},
    notUpdated: {},
    notDestroyed: {},
  }
  for (const [cid, raw] of Object.entries((args.create ?? {}) as Record<string, Obj>)) {
    if (String(raw.email ?? '').toLowerCase() !== a.username) {
      ;(res.notCreated as Obj)[cid] = { type: 'forbiddenFrom' }
      continue
    }
    const id = a.newId('i')
    a.identities.set(id, {
      id,
      name: '',
      replyTo: null,
      bcc: null,
      textSignature: '',
      htmlSignature: '',
      ...raw,
      email: a.username,
      mayDelete: true,
    })
    a.bump('Identity', id, 'created')
    ;(res.created as Obj)[cid] = { id, mayDelete: true }
  }
  for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Obj>)) {
    const i = a.identities.get(id)
    if (i === undefined) {
      ;(res.notUpdated as Obj)[id] = { type: 'notFound' }
      continue
    }
    if ('email' in patch) {
      ;(res.notUpdated as Obj)[id] = { type: 'invalidProperties', properties: ['email'] }
      continue
    }
    Object.assign(i, patch)
    a.bump('Identity', id, 'updated')
    ;(res.updated as Obj)[id] = null
  }
  for (const id of (args.destroy ?? []) as string[]) {
    const i = a.identities.get(id)
    if (i === undefined || i.mayDelete !== true) {
      ;(res.notDestroyed as Obj)[id] = { type: i === undefined ? 'notFound' : 'forbidden' }
      continue
    }
    a.identities.delete(id)
    a.bump('Identity', id, 'destroyed')
    ;(res.destroyed as string[]).push(id)
  }
  res.newState = String(a.state.Identity)
  return res
}

function vacationSet(a: FakeAccount, args: Obj): Obj {
  const res: Obj = { accountId: a.id, oldState: String(a.state.VacationResponse), updated: {}, notUpdated: {} }
  if ((args.create && Object.keys(args.create).length) || (Array.isArray(args.destroy) && args.destroy.length))
    throw new MethodError('invalidArguments', 'VacationResponse is a singleton')
  for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Obj>)) {
    if (id !== 'singleton') {
      ;(res.notUpdated as Obj)[id] = { type: 'notFound' }
      continue
    }
    a.vacation = { ...a.vacation, ...patch, id: 'singleton' }
    a.bump('VacationResponse', id, 'updated')
    ;(res.updated as Obj)[id] = null
  }
  res.newState = String(a.state.VacationResponse)
  return res
}

function snippets(a: FakeAccount, args: Obj): Obj {
  const terms: string[] = []
  const walk = (f: Obj | null | undefined): void => {
    if (f == null) return
    if ('operator' in f) {
      if (f.operator !== 'NOT') for (const c of f.conditions as Obj[]) walk(c)
      return
    }
    for (const k of ['text', 'subject', 'body'] as const) if (typeof f[k] === 'string') terms.push(f[k] as string)
  }
  walk(args.filter as Obj | null | undefined)
  const mark = (s: string): string => {
    let out = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    for (const t of terms) {
      const safe = t
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      out = out.replace(new RegExp(safe, 'gi'), (m) => `<mark>${m}</mark>`)
    }
    return out
  }
  const list = ((args.emailIds ?? []) as string[]).flatMap((id) => {
    const e = a.emails.get(id)
    if (e === undefined) return []
    const p = preview(e)
    return [{ emailId: id, subject: terms.length ? mark(e.subject) : null, preview: terms.length ? mark(p) : null }]
  })
  return { accountId: a.id, list, notFound: [] }
}

function rfc5322(e: Omit<FakeEmail, 'id' | 'blobId' | 'threadId' | 'size'>): string {
  const addr = (l: Addr[]): string => l.map((x) => (x.name ? `"${x.name}" <${x.email}>` : x.email)).join(', ')
  const lines = [
    `From: ${addr(e.from)}`,
    `To: ${addr(e.to)}`,
    ...(e.cc.length ? [`Cc: ${addr(e.cc)}`] : []),
    `Subject: ${e.subject}`,
    `Date: ${new Date(e.sentAt).toUTCString()}`,
    `Message-ID: <${e.messageId[0] ?? 'none'}>`,
    'MIME-Version: 1.0',
    `Content-Type: ${e.html !== null && e.text === null ? 'text/html' : 'text/plain'}; charset=utf-8`,
    '',
    e.text ?? e.html ?? '',
  ]
  return lines.join('\r\n')
}

/** Deterministic demo mail: threads, attachments, HTML with remote images and a script. */
export function seed(fake: JmapFake, username: string, count: number, now = Date.now()): void {
  const a = fake.account(username)
  const people: Addr[] = [
    { name: 'Bob Builder', email: 'bob@example.net' },
    { name: 'Carol Danvers', email: 'carol@example.org' },
    { name: 'Dave Lister', email: 'dave@example.com' },
    { name: 'Eve Polastri', email: 'eve@example.net' },
    { name: null, email: 'noreply@shop.example' },
  ]
  const topics = [
    'Quarterly report',
    'Lunch on Friday?',
    'Server migration plan',
    'Invoice 2026-114',
    'Holiday photos',
    'Re: build failures',
    'Welcome to the team',
    'Conference tickets',
  ]
  const me: Addr = { name: a.username.split('@')[0] ?? null, email: a.username }
  const inbox = a.role('inbox').id
  const archive = a.role('archive').id
  const threads: { id: string; msgid: string; subject: string }[] = []
  // mulberry32: small, deterministic, and good enough in the low bits.
  let r = 42
  const rand = (n: number): number => {
    r = (r + 0x6d2b79f5) | 0
    let t = Math.imul(r ^ (r >>> 15), 1 | r)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % n
  }
  for (let i = 0; i < count; i++) {
    const from = people[rand(people.length)] as Addr
    const reply = threads.length > 0 && rand(4) === 0 ? threads[rand(threads.length)] : undefined
    const subject = reply ? `Re: ${reply.subject}` : `${topics[rand(topics.length)]} #${i}`
    const at = new Date(now - (count - i) * 37 * 60_000).toISOString()
    const msgid = `seed-${i}@example.net`
    const html = i % 7 === 3
    const attach = i % 5 === 1
    const blobId = attach ? a.addBlob(new TextEncoder().encode(`report ${i}\n`), 'text/plain') : undefined
    const e = a.insert({
      mailboxIds: { [i % 11 === 10 ? archive : inbox]: true },
      keywords: i < count - 12 || rand(3) === 0 ? { $seen: true } : rand(5) === 0 ? { $flagged: true } : {},
      receivedAt: at,
      sentAt: at,
      messageId: [msgid],
      inReplyTo: reply ? [reply.msgid] : null,
      references: reply ? [reply.msgid] : null,
      from: [from],
      to: [me],
      cc: rand(4) === 0 ? [people[rand(people.length)] as Addr] : [],
      bcc: [],
      replyTo: null,
      subject,
      text: html
        ? null
        : `Hello,\n\nThis is message ${i} about ${subject}.\nSee https://example.com/doc/${i} for details.\n\n> quoted line\n> another\n\n-- \n${from.name ?? from.email}`,
      html: html
        ? `<html><head><style>p{color:#234}</style></head><body><p>Message <b>${i}</b> with a <a href="https://example.com/x/${i}">link</a>.</p><img src="https://tracker.example/pixel/${i}.gif" alt="pixel"><script>window.top.pwned=1</script><p onclick="alert(1)">click</p></body></html>`
        : null,
      attachments: blobId
        ? [{ blobId, type: 'text/plain', name: `report-${i}.txt`, size: 10, cid: null, disposition: 'attachment' }]
        : [],
      ...(reply ? { threadId: reply.id } : {}),
    })
    if (!reply) threads.push({ id: e.threadId, msgid, subject })
  }
}
