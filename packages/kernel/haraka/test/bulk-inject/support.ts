import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMemoryKv } from '#ban'
import {
  createLogger,
  type SuppressionEntry,
  type SuppressionInput,
  type SuppressionList,
  type TenantId,
  textSink,
} from '#core'
import { createFsQueueStore, type FsQueueStore, type QueueItem } from '#queue'
import { LogCapture, writerSource } from '../../../../../tools/log-ids/index.ts'
import { createInjector, type InjectSettings, type InjectorDeps } from '../../src/bulk-inject/inject.ts'
import { parseTokens } from '../../src/bulk-inject/tokens.ts'

export const TOKEN_A = 'tok-acme-0123456789abcdef0123456789abcdef'
export const TOKEN_B = 'tok-beta-0123456789abcdef0123456789abcdef'
export const sha = (s: string) => createHash('sha256').update(s).digest('hex')

/**
 * A suppression list in memory: the `SuppressionList` contract of haraka/core (address entry, else its domain's,
 * case-insensitive, expired entries ignored), without a store behind it.
 */
export function memorySuppression(
  action: 'reject' | 'drop' = 'reject',
  now = Date.now,
): SuppressionList & {
  entries: SuppressionEntry[]
} {
  const entries: SuppressionEntry[] = []
  const live = (tenant: TenantId | null, target: string) =>
    entries.find((e) => e.tenant === tenant && e.target === target && (e.expires === null || e.expires > now()))
  return {
    entries,
    action,
    async check(tenant, addresses) {
      return addresses.map((a) => {
        const lower = a.toLowerCase()
        return live(tenant, lower) ?? live(tenant, lower.slice(lower.lastIndexOf('@') + 1)) ?? null
      })
    },
    async add(input: SuppressionInput) {
      const entry: SuppressionEntry = {
        tenant: input.tenant,
        target: input.target.toLowerCase(),
        reason: input.reason,
        source: input.source,
        created: now(),
        expires: input.expires ?? null,
      }
      const i = entries.findIndex((e) => e.tenant === entry.tenant && e.target === entry.target)
      if (i >= 0) entries[i] = entry
      else entries.push(entry)
      return entry
    },
    async remove(tenant, target) {
      const i = entries.findIndex((e) => e.tenant === tenant && e.target === target.toLowerCase())
      if (i >= 0) entries.splice(i, 1)
      return i >= 0
    },
    async list(query) {
      return { entries: entries.filter((e) => e.tenant === query.tenant), next: null }
    },
    unsubscribeUrl: (tenant, address) =>
      `https://mx.example/unsubscribe/${tenant ?? '-'}/${encodeURIComponent(address)}`,
    unsubscribeTarget: () => null,
  }
}

export const SETTINGS: InjectSettings = {
  maxRecipients: 10,
  maxMessageSize: 64 * 1024,
  rate: 100,
  idempotencyWindowMs: 60_000,
  poolHeader: 'X-Haraka-Pool',
  templateIterations: 100,
  templateDepth: 8,
}

export interface Harness {
  readonly queue: FsQueueStore
  readonly suppression: ReturnType<typeof memorySuppression>
  readonly capture: LogCapture
  settings: InjectSettings
  post(
    body: unknown,
    opts?: { token?: string | null; headers?: Record<string, string>; raw?: string },
  ): Promise<{
    status: number
    headers: Headers
    body: Record<string, unknown>
  }>
  item(id: string): Promise<{ item: QueueItem; message: string }>
  handle(request: Request): Promise<Response>
  close(): Promise<void>
}

/** The injector over a real file queue in a temp dir, a memory KV, two tenants' tokens and a directory of domains. */
export async function harness(over: Partial<InjectorDeps> = {}): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulk-inject-'))
  const queue = createFsQueueStore({ dir, fsync: false, exclusive: true, watch: false })
  const kv = createMemoryKv()
  const suppression = memorySuppression()
  const source = writerSource()
  const capture = new LogCapture([source])
  const log = createLogger(
    { sinks: [textSink((line) => source.write(`${line}\n`))], level: 'debug' },
    { scope: 'boot' },
  )
  const tokens = parseTokens({
    'token:acme': { secret_sha256: sha(TOKEN_A), tenant: 'acme', domains: 'news.example', pools: 'bulk, warm' },
    'token:beta': { secret_sha256: sha(TOKEN_B), tenant: 'beta', rate: '3' },
  })
  const directory = new Map<string, TenantId | null>([
    ['acme.example', 'acme' as TenantId],
    ['beta.example', 'beta' as TenantId],
    ['local.example', null],
  ])
  const h: Harness = {
    queue,
    suppression,
    capture,
    settings: SETTINGS,
    async post(body, opts = {}) {
      const token = opts.token === undefined ? TOKEN_A : opts.token
      const res = await injector.handle(
        new Request('http://mx.example/api/v1/inject', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token === null ? {} : { authorization: `Bearer ${token}` }),
            ...opts.headers,
          },
          body: opts.raw ?? JSON.stringify(body),
        }),
        AbortSignal.timeout(30_000),
        { ip: '192.0.2.1' },
      )
      return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, unknown> }
    },
    handle: (request) => injector.handle(request, AbortSignal.timeout(30_000)),
    async item(id) {
      const item = (await queue.get(id as QueueItem['id'])) as QueueItem
      const message = await new Response(await queue.body(item.id)).text()
      return { item, message }
    },
    async close() {
      await queue.close()
      kv.close()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
  const injector = createInjector({
    settings: () => h.settings,
    tokens: () => tokens,
    kv,
    queue: () => queue,
    route: async (domain) => ({ class: 'remote', domain, transport: 'smtp', relay: null }),
    domainOwner: async (domain) => (directory.has(domain) ? { tenant: directory.get(domain) ?? null } : null),
    suppression: () => suppression,
    sign: async (_message, domain) => `DKIM-Signature: v=1; d=${domain}; b=test\r\n`,
    log,
    ...over,
  })
  return h
}

export const structured = (over: Record<string, unknown> = {}) => ({
  envelope_from: 'bounces@acme.example',
  content: {
    from: { email: 'news@acme.example', name: 'Acme News' },
    subject: 'Hello {{first}}',
    text: 'Hi {{first}}, your code is {{code}}.',
    html: '<p>Hi {{first}}</p>',
  },
  recipients: [
    { email: 'ann@dest.example', substitutions: { first: 'Ann', code: 'A1' } },
    { email: 'bob@dest.example', substitutions: { first: 'Bob <b>', code: 'B2' } },
  ],
  ...over,
})
