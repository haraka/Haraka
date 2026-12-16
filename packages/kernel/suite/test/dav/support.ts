import {
  type AccountId,
  createLogger,
  type HookKernel,
  type KeyValueStore,
  type PrincipalId,
  textSink,
} from 'haraka/core'
import { schema } from '@haraka/config/schema'
import type { DirectoryBackend } from '#auth'
import {
  type GroupwareService,
  groupwareParser,
  type ImipHooks,
  recurrenceExpander,
  type VCardCodec,
  vcardCodec,
} from '#groupware'
import type { DkimKeyStore } from 'haraka/outbound'
import { memoryQueue } from '../deliver/support/memory-queue.ts'
import { messageIndexer } from '@haraka/message-index'
import {
  createGroupwareService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createMemoryGroupwareDriver,
  createMemoryShareIndex,
  createSharingService,
  createStoreService,
  DEFAULT_GROUPWARE_DEFAULTS,
  groupwareSharingDriver,
  type PrincipalResolver,
  type SharingPrincipal,
  type SharingService,
} from '#store'
import {
  createDavHandler,
  type DavConfig,
  davConfigShape,
  type DavHandlerOptions,
  type DavPrincipal,
  createScheduler,
  type ItipApplied,
  parseXml,
  textOf,
  type XmlElement,
} from '#dav'

/** The fixtures' "now": their 2026 events stay inside the instance index window whatever the date. */
export const FIXED_NOW = Date.UTC(2026, 0, 1)

export const USERS: Readonly<Record<string, DavPrincipal>> = {
  alice: {
    id: 'p-alice' as PrincipalId,
    account: 'acct-alice' as AccountId,
    name: 'alice',
    displayName: 'Alice A',
    emails: ['alice@example.com'],
  },
  bob: {
    id: 'p-bob' as PrincipalId,
    account: 'acct-bob' as AccountId,
    name: 'bob',
    displayName: 'Bob',
    emails: ['bob@example.com'],
  },
}

const sharingPrincipal = (u: DavPrincipal): SharingPrincipal => ({
  id: u.id,
  kind: 'individual',
  name: u.name,
  displayName: u.displayName,
  emails: u.emails,
  account: u.account,
  tenant: null,
  disabled: false,
})

/** A `PrincipalResolver` over `USERS`. */
export function usersResolver(): PrincipalResolver {
  const all = Object.values(USERS).map(sharingPrincipal)
  return {
    principal: async (id) => all.find((p) => p.id === id) ?? null,
    byAccount: async (account) => all.find((p) => p.account === account) ?? null,
    lookup: async (name) =>
      all.find((p) => p.name === name.toLowerCase() || p.emails.includes(name.toLowerCase())) ?? null,
    groupsOf: async () => [],
    search: async () => ({ items: all, next: null }),
  }
}

/** The groupware store and the sharing service over it, in memory, for `USERS`. */
export function davWorld(): { groupware: GroupwareService; sharing: SharingService } {
  const notifier = createInProcessNotifier()
  const driver = createMemoryGroupwareDriver()
  const store = createStoreService({
    driver: createMemoryDriver(),
    blobs: createMemoryBlobStore(),
    notifier,
    indexer: messageIndexer,
  })
  const groupware = createGroupwareService({ driver, notifier })
  const sharing = createSharingService({
    store,
    groupware,
    driver: groupwareSharingDriver({
      groupware: driver,
      index: createMemoryShareIndex(),
      defaults: DEFAULT_GROUPWARE_DEFAULTS,
    }),
    principals: usersResolver(),
    notifier,
  })
  return { groupware, sharing }
}

export function davConfig(raw: Record<string, unknown> = {}): DavConfig {
  const r = schema(davConfigShape)['~standard'].validate(raw) as { value: DavConfig }
  return r.value
}

export const card = (uid: string, fn: string, emails: readonly string[] = []) =>
  ['BEGIN:VCARD', 'VERSION:4.0', `FN:${fn}`, `UID:${uid}`, ...emails.map((e) => `EMAIL:${e}`), 'END:VCARD', ''].join(
    '\r\n',
  )

export const event = (uid: string, summary = 'Meeting') =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTART:20260302T100000Z',
    'DTEND:20260302T110000Z',
    `SUMMARY:${summary}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

export interface DavFixture {
  readonly groupware: GroupwareService
  readonly world: ReturnType<typeof davWorld>
  readonly lines: string[]
  /** Sends a request as `user` (Basic); `user: null` sends none. */
  request(
    method: string,
    path: string,
    opts?: { body?: string | Uint8Array; headers?: Record<string, string>; user?: string | null; secure?: boolean },
  ): Promise<Response>
  /** Sends and parses a 207. */
  multistatus(method: string, path: string, body: string, headers?: Record<string, string>): Promise<XmlElement>
}

export function davFixture(
  options: Partial<
    Pick<
      DavHandlerOptions,
      'parser' | 'vcard' | 'now' | 'maxOpenAccounts' | 'principalOf' | 'expander' | 'scheduler' | 'directory'
    >
  > & {
    config?: Record<string, unknown>
    world?: ReturnType<typeof davWorld>
    vcard?: VCardCodec
  } = {},
): DavFixture {
  const world = options.world ?? davWorld()
  const { groupware, sharing } = world
  const lines: string[] = []
  const log = createLogger({ sinks: [textSink((l) => lines.push(l))], level: 'protocol' }, { scope: 'boot' })
  const config = davConfig(options.config)
  const principals = usersResolver()
  const handler = createDavHandler({
    sharing: () => sharing,
    directoryPrincipal: (id) => principals.principal(id),
    authenticate: async (request) => {
      const header = request.headers.get('authorization')
      const user = header ? Buffer.from(header.slice(6), 'base64').toString().split(':')[0] : undefined
      const principal = user === undefined ? undefined : USERS[user]
      return principal ? { ok: true, principal } : { ok: false, response: new Response(null, { status: 401 }) }
    },
    config: () => config,
    log,
    parser: 'parser' in options ? options.parser : groupwareParser,
    vcard: 'vcard' in options ? options.vcard : vcardCodec,
    now: options.now ?? (() => FIXED_NOW),
    ...(options.maxOpenAccounts && { maxOpenAccounts: options.maxOpenAccounts }),
    ...(options.principalOf && { principalOf: options.principalOf }),
    ...(options.expander && { expander: options.expander }),
    ...(options.scheduler && { scheduler: options.scheduler }),
    ...(options.directory && { directory: options.directory }),
  })
  const request: DavFixture['request'] = (method, path, opts = {}) => {
    const user = opts.user === undefined ? 'alice' : opts.user
    const headers: Record<string, string> = {
      ...(user === null ? {} : { authorization: `Basic ${Buffer.from(`${user}:pw`).toString('base64')}` }),
      ...opts.headers,
    }
    return handler(
      new Request(`http://dav.test${path}`, {
        method,
        headers,
        // bytes, so Request adds no text/plain content type of its own
        ...(opts.body !== undefined && {
          body: typeof opts.body === 'string' ? new TextEncoder().encode(opts.body) : opts.body,
        }),
      }),
      undefined,
      { ip: '127.0.0.1', secure: opts.secure ?? true },
    )
  }
  return {
    groupware,
    world,
    lines,
    request,
    async multistatus(method, path, body, headers = {}) {
      const res = await request(method, path, { body, headers: { 'content-type': 'application/xml', ...headers } })
      const text = await res.text()
      if (res.status !== 207) throw new Error(`${method} ${path}: ${res.status} ${text}`)
      return parseXml(text)
    },
  }
}

/** `{href → {prop clark → [status, text]}}` of a multistatus. */
export function props(ms: XmlElement): Map<string, Map<string, { status: number; el: XmlElement }>> {
  const out = new Map<string, Map<string, { status: number; el: XmlElement }>>()
  for (const r of ms.children) {
    if (typeof r === 'string' || r.name !== '{DAV:}response') continue
    const href = text(r, '{DAV:}href')
    const m = new Map<string, { status: number; el: XmlElement }>()
    for (const ps of r.children) {
      if (typeof ps === 'string' || ps.name !== '{DAV:}propstat') continue
      const status = Number(text(ps, '{DAV:}status').split(' ')[1])
      const prop = ps.children.find((c): c is XmlElement => typeof c !== 'string' && c.name === '{DAV:}prop')
      for (const p of prop?.children ?? []) if (typeof p !== 'string') m.set(p.name, { status, el: p })
    }
    out.set(href, m)
  }
  return out
}

/** The text of the first descendant named `name`. */
export function text(el: XmlElement, name: string): string {
  const found = find(el, name)
  return found ? textOf(found) : ''
}

export function find(el: XmlElement, name: string): XmlElement | undefined {
  for (const c of el.children) {
    if (typeof c === 'string') continue
    if (c.name === name) return c
    const f = find(c, name)
    if (f) return f
  }
  return undefined
}

/** Every `DAV:response` href with its `DAV:status` (status-only responses). */
export function statuses(ms: XmlElement): Map<string, number> {
  const out = new Map<string, number>()
  for (const r of ms.children) {
    if (typeof r === 'string' || r.name !== '{DAV:}response') continue
    const st = r.children.find((c): c is XmlElement => typeof c !== 'string' && c.name === '{DAV:}status')
    if (st) out.set(text(r, '{DAV:}href'), Number(text(r, '{DAV:}status').split(' ')[1]))
  }
  return out
}

export const PROPFIND = (...props: string[]) =>
  `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/"><d:prop>${props.map((p) => `<${p}/>`).join('')}</d:prop></d:propfind>`

/** A directory over `USERS` for the scheduler: their e-mail addresses resolve to their accounts. */
export function usersDirectory(): DirectoryBackend {
  const byEmail = new Map(Object.values(USERS).flatMap((u) => u.emails.map((e) => [e, u] as const)))
  const principalOf = (u: DavPrincipal) => ({
    id: u.id,
    kind: 'individual',
    name: u.name,
    tenant: null,
    account: u.account,
    emails: u.emails,
    disabled: false,
  })
  return {
    principal: async (id: string) => {
      const u = Object.values(USERS).find((x) => x.id === id)
      return u ? principalOf(u) : null
    },
    resolveAddress: async (address: string) => {
      const u = byEmail.get(address.toLowerCase())
      return u
        ? {
            type: 'principal',
            principal: principalOf(u),
            detail: null,
          }
        : { type: 'unknown' }
    },
  } as unknown as DirectoryBackend
}

/** A DAV fixture with the scheduling service: local users from `USERS`, other addresses into a memory queue. */
export function schedulingFixture(
  options: {
    config?: Record<string, unknown>
    dkim?: DkimKeyStore
    kernel?: HookKernel<ImipHooks>
    /** The clock the handler and the scheduler read; the fixtures' fixed now. */
    now?: () => number
    /** The shared KV store the scheduler counts iMIP in; its own otherwise. */
    kv?: KeyValueStore
  } = {},
) {
  const world = davWorld()
  const { groupware } = world
  const queue = memoryQueue()
  const applied: ItipApplied[] = []
  const lines: string[] = []
  const scheduler = createScheduler({
    groupware: () => groupware,
    directory: usersDirectory,
    queue: () => queue,
    ...(options.dkim && { dkimKeys: () => options.dkim }),
    parser: groupwareParser,
    config: () => davConfig(options.config),
    log: createLogger({ sinks: [textSink((l) => lines.push(l))] }, { scope: 'boot' }),
    me: 'dav.test',
    now: options.now ?? (() => FIXED_NOW),
    ...(options.kernel && { kernel: options.kernel }),
    ...(options.kv && { kv: () => options.kv }),
    onApplied: async (a) => void applied.push(a),
  })
  const f = davFixture({
    world,
    scheduler,
    expander: recurrenceExpander,
    ...(options.now && { now: options.now }),
    ...(options.config && { config: options.config }),
  })
  return { ...f, scheduler, queue, applied, schedulerLog: lines }
}
