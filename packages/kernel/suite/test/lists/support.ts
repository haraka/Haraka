import type { AddressResolution, Principal } from '#auth'
import { openSqliteDb, SqlKeyValueStore } from '#auth'
import type { AuthIdentity, JsonValue, PrincipalId, QueueId } from 'haraka/core'
import { createLogger, jsonSink } from 'haraka/core'
import type { ListDelivery, RecipientOutcome } from '#deliver'
import type { QueueItem } from 'haraka/queue'
import { createListEngine, type ListEngineOptions, type ListMail } from '../../src/lists/engine.ts'
import { createRequestLimiter, type RequestLimits } from '../../src/lists/limits.ts'
import { listSettings, listSettingsDefaults, type ListSettings } from '../../src/lists/settings.ts'
import { ListStore, migrateLists } from '../../src/lists/store.ts'

export const LIST: Principal = {
  id: 'p-team' as PrincipalId,
  kind: 'list',
  name: 'team',
  tenant: null,
  account: null,
  emails: ['team@example.com'],
  displayName: 'Team',
  disabled: false,
}

export function logger() {
  const lines: string[] = []
  const log = createLogger({ sinks: [jsonSink((l) => lines.push(l))], level: 'debug' }, { scope: 'worker:0' })
  return { log, lines }
}

export async function openStore(now: () => number = () => 1_000_000) {
  const db = openSqliteDb(':memory:')
  await migrateLists(db)
  return { db, store: new ListStore(db, now) }
}

export function toAddress(raw: string): QueueItem['mailFrom'] {
  const at = raw.lastIndexOf('@')
  return {
    address: raw,
    user: at < 0 ? raw || null : raw.slice(0, at),
    host: at < 0 ? null : raw.slice(at + 1),
    original: raw,
    isNull: () => raw === '',
    format: () => `<${raw}>`,
  }
}

export const OWNER: Principal = {
  ...LIST,
  id: 'p-owner' as PrincipalId,
  kind: 'individual',
  name: 'owner',
  emails: ['owner@example.com'],
}

/** What the SMTP session recorded about this delivery's sender; by default an SPF pass for the envelope sender. */
export interface Received {
  readonly notes?: Readonly<Record<string, JsonValue>>
  readonly auth?: AuthIdentity | null
}

const spfPass = { sender_auth: { verified: true, by: 'spf', spf: 'pass', dkim: [] } }
export const dkimPass = (...dkim: string[]): Received => ({
  notes: { sender_auth: { verified: true, by: 'dkim', spf: 'softfail', dkim } },
})
export const authenticated = (principal: PrincipalId): Received => ({
  notes: { sender_auth: { verified: true, by: 'auth', spf: null, dkim: [] } },
  auth: {
    principal,
    account: null,
    username: principal,
    authzid: null,
    mechanism: 'PLAIN',
    credential: 'password',
    tenant: null,
    domain: null,
  },
})

let n = 0
export function item(
  from = 'alice@example.com',
  remoteIp: string | null = '192.0.2.1',
  received: Received = {},
): QueueItem {
  n++
  return {
    id: `Q${n}` as QueueId,
    traceId: `t${n}` as QueueItem['traceId'],
    tenant: null,
    destination: { class: 'local', domain: 'store', transport: 'store', relay: null },
    mailFrom: toAddress(from),
    mailParams: {},
    rcpts: [],
    notes: received.notes ?? spfPass,
    origin: { session: null, txn: null, remoteIp, auth: received.auth ?? null },
    size: 0,
    queuedAt: 0,
    nextAttemptAt: 0,
    attempts: 0,
    tlsPolicy: null,
    tlsAttempts: [],
    dsn: {},
    priority: 0,
  }
}

export const mail = (headers: Record<string, string>, body = 'Hello list.') =>
  `${Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n')}\r\n\r\n${body}\r\n`

export const POST = mail({
  From: 'Alice <alice@example.com>',
  To: 'team@example.com',
  Subject: 'Plans',
  'Message-ID': '<p1@example.com>',
})

export async function setup(
  settings: Partial<Record<keyof ListSettings, unknown>> = {},
  extra: Partial<ListEngineOptions> = {},
  limits?: Partial<RequestLimits>,
) {
  let clock = 1_000_000
  const now = () => clock
  const { db, store } = await openStore(now)
  await store.putSettings(listSettings({ owners: ['owner@example.com'], ...settings }, listSettingsDefaults(LIST.id)))
  const members = ['alice@example.com', 'bob@remote.test']
  const sent: ListMail[] = []
  const archived: { list: PrincipalId; text: string }[] = []
  const { log, lines } = logger()
  const limiterOf = (scope?: string) =>
    limits &&
    createRequestLimiter({ kv: new SqlKeyValueStore(db, now, 'list_kv'), log, limits, ...(scope && { scope }) })
  const limiter = limiterOf()
  const heldLimiter = limiterOf('held')
  const directory = {
    async principal(id: PrincipalId) {
      return [LIST, OWNER].find((p) => p.id === id) ?? null
    },
    async resolveAddress(address: string): Promise<AddressResolution> {
      return address === 'team@example.com' ? { type: 'list', list: LIST, members, detail: null } : { type: 'unknown' }
    },
  }
  const engine = createListEngine({
    store,
    directory,
    secret: 'test-secret',
    url: 'https://mail.example.com/',
    send: async (m) => {
      sent.push(m)
      return `S${sent.length}` as QueueId
    },
    dmarc: async (domain) =>
      domain === 'strict.test' ? 'reject' : domain === 'down.test' ? Promise.reject(new Error('SERVFAIL')) : 'none',
    archive: {
      async append(list, bytes) {
        archived.push({ list: list.id, text: Buffer.from(bytes).toString() })
      },
    },
    log,
    now,
    ...(limiter && { limiter }),
    ...(heldLimiter && { heldLimiter }),
    ...extra,
  })
  const deliver = (
    raw: string,
    detail: string | null = null,
    from = 'alice@example.com',
    size?: number,
    ip: string | null = '192.0.2.1',
    received: Received = {},
  ) => {
    const d: ListDelivery = {
      item: item(from, ip, received),
      address: toAddress(detail ? `team+${detail}@example.com` : 'team@example.com'),
      list: LIST,
      detail,
      members,
      size: size ?? Buffer.byteLength(raw),
      log,
      body: () =>
        new ReadableStream({
          start(c) {
            c.enqueue(Buffer.from(raw))
            c.close()
          },
        }),
    }
    return engine.receive(d) as Promise<RecipientOutcome & { readonly reason?: string }>
  }
  const text = (m: ListMail) => Buffer.from(m.bytes).toString()
  return {
    db,
    store,
    engine,
    sent,
    archived,
    lines,
    members,
    deliver,
    text,
    directory,
    limiter,
    tick: (ms: number) => {
      clock += ms
    },
    close: () => db.close(),
  }
}
