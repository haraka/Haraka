import { randomBytes } from 'node:crypto'
import type { JsonSchema } from './schema.ts'
import { complete, type Tool, type ToolContext, ToolError } from './tools.ts'

/**
 * The admin HTTP API under `/api/v1`: in process, the server's own routes with an operator session; on stdio, the
 * running server over HTTP. Operator tools go through it, so they get the admin API's checks and audit lines.
 */
export type AdminFetch = (path: string, init: RequestInit, ctx: ToolContext) => Promise<Response>

const str = (description: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({
  type: 'string',
  description,
  ...extra,
})
const read = { readOnlyHint: true, openWorldHint: false } as const
const QUEUE_FILTER = {
  domain: str('Recipient domain', { maxLength: 255 }),
  rcpt: str('Recipient address', { maxLength: 320 }),
  from: str('Sender address', { maxLength: 320 }),
  class: str('Traffic class (remote, local, dsn, report)', { maxLength: 32 }),
} satisfies Record<string, JsonSchema>

/** Key metrics `server_health` reports: Prometheus series summed per name. */
const KEY_METRICS =
  /^haraka_(smtp_|queue_|outbound_|deliver|imap_|jmap_|auth_|unhandled|store_|process_resident|connections|sessions)/

/** Sums Prometheus text-format samples per metric name (histogram buckets left out). */
export function summariseMetrics(text: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const line of text.split('\n')) {
    const m = /^([a-zA-Z_:][\w:]*)(?:\{[^}]*\})? (\S+)/.exec(line)
    if (!m || m[1]?.endsWith('_bucket') || !KEY_METRICS.test(m[1] as string)) continue
    const value = Number(m[2])
    if (Number.isFinite(value)) out[m[1] as string] = (out[m[1] as string] ?? 0) + value
  }
  return out
}

export function operatorTools(admin: AdminFetch): Tool[] {
  async function api(ctx: ToolContext, method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await admin(
      path,
      {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
      },
      ctx,
    )
    const text = await res.text()
    if (!res.ok) throw new ToolError(`admin API ${method} ${path}: ${res.status} ${text.slice(0, 500)}`)
    return text ? JSON.parse(text) : null
  }
  const query = (args: Record<string, unknown>, keys: readonly string[]) => {
    const q = new URLSearchParams()
    for (const k of keys) if (args[k] !== undefined) q.set(k, String(args[k]))
    return q.size ? `?${q}` : ''
  }
  /** Encodes one admin API URL segment, refusing dot-segments (`.` / `..`) and control characters. */
  function segment(value: string, label: string): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: URL path segments carry no control characters
    if (value === '' || value === '.' || value === '..' || /[\x00-\x1f\x7f]/.test(value))
      throw new ToolError(`invalid ${label}`)
    return encodeURIComponent(value)
  }
  /** A principal id from an id or a login/address. */
  async function principalId(ctx: ToolContext, account: string): Promise<string> {
    const seg = segment(account, 'account')
    const byId = await admin(`/directory/principals/${seg}`, { method: 'GET' }, ctx)
    if (byId.ok) return account
    const page = (await api(
      ctx,
      'GET',
      `/directory/principals${query({ search: account, limit: 50 }, ['search', 'limit'])}`,
    )) as {
      items: { id: string; name: string; emails: string[] }[]
    }
    const lower = account.toLowerCase()
    const hit = page.items.find(
      (p) => p.name.toLowerCase() === lower || p.emails.some((e) => e.toLowerCase() === lower),
    )
    if (!hit) throw new ToolError(`no account ${account}`)
    return hit.id
  }
  const tool = (t: Omit<Tool, 'scope'>): Tool => ({ ...t, scope: 'admin' })

  return [
    tool({
      name: 'queue_stats',
      title: 'Queue statistics',
      description: 'Outbound queue counts by state and traffic class.',
      annotations: read,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: async (_a, ctx) => complete({ stats: await api(ctx, 'GET', '/queue/stats') }),
    }),
    tool({
      name: 'queue_list',
      title: 'List queued mail',
      description: 'Queued messages, filtered; page with the returned cursor.',
      annotations: read,
      inputSchema: {
        type: 'object',
        properties: {
          ...QUEUE_FILTER,
          state: str('ready, deferred, leased or quarantined', {
            enum: ['ready', 'deferred', 'leased', 'quarantined'],
          }),
          limit: { type: 'integer', minimum: 1, maximum: 1000 },
          cursor: str('The cursor of the previous page', { maxLength: 500 }),
        },
        additionalProperties: false,
      },
      run: async (args, ctx) =>
        complete({
          page: await api(
            ctx,
            'GET',
            `/queue${query(args, ['domain', 'rcpt', 'from', 'class', 'state', 'limit', 'cursor'])}`,
          ),
        }),
    }),
    tool({
      name: 'queue_inspect',
      title: 'Inspect a queued message',
      description: 'One queue item: envelope, per-recipient status and last replies, attempts, TLS.',
      annotations: read,
      inputSchema: {
        type: 'object',
        properties: { id: str('Queue id', { maxLength: 255 }) },
        required: ['id'],
        additionalProperties: false,
      },
      run: async (args, ctx) =>
        complete({ item: await api(ctx, 'GET', `/queue/${segment(String(args.id), 'queue id')}`) }),
    }),
    tool({
      name: 'queue_retry',
      title: 'Retry queued mail now',
      description: 'Retry matching deferred mail at once (no filter: all of it).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: { type: 'object', properties: QUEUE_FILTER, additionalProperties: false },
      run: async (args, ctx) =>
        complete(
          (await api(ctx, 'POST', `/queue/retry${query(args, ['domain', 'rcpt', 'from', 'class'])}`)) as Record<
            string,
            unknown
          >,
        ),
    }),
    tool({
      name: 'queue_discard',
      title: 'Discard a queued message',
      description: 'Remove one message from the queue without delivering or bouncing it.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { id: str('Queue id', { maxLength: 255 }) },
        required: ['id'],
        additionalProperties: false,
      },
      run: async (args, ctx) =>
        complete(
          (await api(ctx, 'DELETE', `/queue/${segment(String(args.id), 'queue id')}`)) as Record<string, unknown>,
        ),
    }),
    tool({
      name: 'server_health',
      title: 'Server health',
      description: 'Readiness, each service check, and key counters (SMTP, queue, deliveries, IMAP, JMAP, auth).',
      annotations: read,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async run(_a, ctx) {
        const health = await (await admin('/readyz', { method: 'GET' }, ctx)).json()
        const metrics = await admin('/metrics', { method: 'GET' }, ctx)
        return complete({ health, metrics: summariseMetrics(await metrics.text()) })
      },
    }),
    tool({
      name: 'dns_doctor',
      title: 'DNS doctor',
      description:
        'Check a domain’s MX, SPF, DKIM, DMARC, MTA-STS, TLS-RPT and autoconfig records against what this server needs.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: { domain: str('Mail domain', { maxLength: 255 }) },
        required: ['domain'],
        additionalProperties: false,
      },
      run: async (args, ctx) =>
        complete({
          report: await api(ctx, 'GET', `/onboard/domains/${segment(String(args.domain), 'domain')}/doctor`),
        }),
    }),
    tool({
      name: 'account_list',
      title: 'List accounts',
      description: 'Directory principals (users, groups, lists), filtered by a name or address part.',
      annotations: read,
      inputSchema: {
        type: 'object',
        properties: {
          search: str('Part of a name or address', { maxLength: 320 }),
          limit: { type: 'integer', minimum: 1, maximum: 500 },
          after: str('The `next` cursor of the previous page', { maxLength: 500 }),
        },
        additionalProperties: false,
      },
      run: async (args, ctx) =>
        complete({ page: await api(ctx, 'GET', `/directory/principals${query(args, ['search', 'limit', 'after'])}`) }),
    }),
    tool({
      name: 'account_create',
      title: 'Create an account',
      description:
        'Create a user with a mailbox. Without a password a random one is set and returned once; give it to the user over a safe channel.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          name: str('Login, usually the email address', { maxLength: 320 }),
          emails: {
            type: 'array',
            items: { type: 'string', maxLength: 320 },
            maxItems: 50,
            description: 'Addresses (default: the login)',
          },
          displayName: str('Full name', { maxLength: 200 }),
          password: str('Initial password', { minLength: 8, maxLength: 1000 }),
        },
        required: ['name'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const name = String(args.name)
        const password = typeof args.password === 'string' ? args.password : randomBytes(15).toString('base64url')
        const created = await api(ctx, 'POST', '/directory/principals', {
          kind: 'individual',
          name,
          emails: (args.emails as string[] | undefined) ?? (name.includes('@') ? [name] : []),
          ...(typeof args.displayName === 'string' ? { displayName: args.displayName } : {}),
          password,
        })
        return complete({
          account: created,
          ...(typeof args.password === 'string' ? {} : { password }),
        })
      },
    }),
    tool({
      name: 'account_disable',
      title: 'Disable or enable an account',
      description: 'Disable an account (sign-ins, sessions and connected apps stop at once), or enable it again.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          account: str('Login, address or principal id', { maxLength: 320 }),
          disabled: { type: 'boolean', description: 'true disables (default), false enables' },
        },
        required: ['account'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const id = await principalId(ctx, String(args.account))
        const updated = (await api(ctx, 'PATCH', `/directory/principals/${segment(id, 'account')}`, {
          disabled: args.disabled !== false,
        })) as { name: string; disabled: boolean }
        return complete({ account: updated.name, disabled: updated.disabled })
      },
    }),
    tool({
      name: 'account_app_password',
      title: 'Reset an app password',
      description:
        'Revoke the account’s app passwords with this label and create a new one; the secret is returned once.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          account: str('Login, address or principal id', { maxLength: 320 }),
          label: str('Which app password (e.g. "Phone")', { maxLength: 100 }),
        },
        required: ['account', 'label'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const id = segment(await principalId(ctx, String(args.account)), 'account')
        const { items } = (await api(ctx, 'GET', `/directory/principals/${id}/credentials`)) as {
          items: { id: string; kind: string; label?: string }[]
        }
        const old = items.filter((c) => c.kind === 'app-password' && c.label === args.label)
        // the new one first: a refused creation (reauth-required) must not leave the account without the old one
        const created = (await api(ctx, 'POST', `/directory/principals/${id}/app-passwords`, {
          label: args.label,
        })) as {
          id: string
          secret: string
        }
        for (const c of old)
          await api(ctx, 'DELETE', `/directory/principals/${id}/credentials/${segment(c.id, 'credential id')}`)
        return complete({ label: args.label, revoked: old.length, credentialId: created.id, secret: created.secret })
      },
    }),
    tool({
      name: 'delivery_results',
      title: 'Delivery results',
      description:
        'What happened to a message by its queue or transaction id (from logs, bounces or Received headers): queue state, per-recipient status and last reply, and the decisions taken on it.',
      annotations: read,
      inputSchema: {
        type: 'object',
        properties: { id: str('Queue id or transaction id', { maxLength: 255 }) },
        required: ['id'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const id = segment(String(args.id), 'id')
        const optional = async (path: string) => {
          const res = await admin(path, { method: 'GET' }, ctx)
          if (res.status === 404) return null
          if (!res.ok) throw new ToolError(`admin API GET ${path}: ${res.status}`)
          return res.json()
        }
        const queued = (await optional(`/queue/${id}`)) as {
          rcpts: { address: unknown; status: string; attempts: number; lastReply?: unknown }[]
          attempts: number
          nextAttemptAt: number
        } | null
        const explained = await optional(`/explain/${id}`)
        if (!queued && !explained) throw new ToolError(`no queued message or recent transaction ${String(args.id)}`)
        return complete({
          queue: queued
            ? {
                attempts: queued.attempts,
                nextAttemptAt: new Date(queued.nextAttemptAt).toISOString(),
                recipients: queued.rcpts.map((r) => ({
                  address: r.address,
                  status: r.status,
                  attempts: r.attempts,
                  lastReply: r.lastReply ?? null,
                })),
              }
            : null,
          explain: explained,
        })
      },
    }),
  ]
}
