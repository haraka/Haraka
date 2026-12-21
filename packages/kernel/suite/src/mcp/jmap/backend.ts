import type { JmapPrincipal, JmapResponse } from '#jmap'
import { principalFromDirectory } from '#jmap'
import type { Cancellable } from 'haraka/core'
import { isObject } from '../protocol.ts'
import { type Tool, type ToolContext, ToolError } from '../tools.ts'

/** `JmapServer.call`: the in-process JMAP method layer (one data path with JMAP's access checks, quotas, push). */
export interface JmapBackend {
  call(principal: JmapPrincipal, request: unknown, signal?: Cancellable): Promise<JmapResponse>
  /** The user's RFC 8620 session: its own account and the shared ones it subscribed to (RFC 9670 §1.4). */
  session(principal: JmapPrincipal, signal?: Cancellable): Promise<JmapSession>
}

/** What the tools read of the JMAP session. */
export interface JmapSession {
  readonly capabilities: Readonly<Record<string, unknown>>
  readonly accounts: Readonly<
    Record<
      string,
      {
        readonly name: string
        readonly isPersonal: boolean
        readonly isReadOnly: boolean
        readonly accountCapabilities: Readonly<Record<string, unknown>>
      }
    >
  >
}

export const USING = {
  mail: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
  submission: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'],
  calendars: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars'],
  contacts: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:contacts'],
  files: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:filenode', 'urn:ietf:params:jmap:blob'],
  sieve: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:sieve', 'urn:ietf:params:jmap:blob'],
} as const

export type Call = readonly [string, Record<string, unknown>, string]
export type Results = ReadonlyMap<string, Record<string, unknown>>

/** One account's JMAP session for a tool call. */
export interface Jmap {
  readonly accountId: string
  readonly principal: JmapPrincipal
  /** The caller's grant limits history to this many days; null = unlimited. */
  readonly historyDays: number | null
  /** The window's start as an RFC 8620 UTCDate (seconds): mail received, and events ended, before it are hidden. */
  readonly since: string | null
  /**
   * Runs the calls; a method error becomes a ToolError. Results by call id: the first response of an id (implicit
   * calls, such as onSuccessUpdateEmail's Email/set, follow it under the same id).
   */
  run(using: readonly string[], calls: readonly Call[]): Promise<Results>
  /** A `/get` of `ids` in as many calls as the server's maxObjectsInGet needs; the objects in the order found. */
  get(
    using: readonly string[],
    method: string,
    ids: readonly string[],
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>[]>
}

/** The `account` argument of the user tools: an account from mail_list_accounts, the caller's own by default. */
export const ACCOUNT_ARG = {
  type: 'string',
  description: 'An account id from mail_list_accounts (a shared or delegated account); default your own',
  maxLength: 255,
} as const

/**
 * The caller's JMAP session in one account: its own, or `account` (another's it may reach; JMAP's sharing views
 * decide what it sees there).
 */
export function jmapFor(backend: JmapBackend, ctx: ToolContext, account?: unknown): Jmap {
  const p = ctx.caller.principal
  const found = p ? principalFromDirectory(p) : null
  if (!found) throw new ToolError('this tool needs a mail account; the caller has none')
  const principal = { ...found, client: ctx.caller.client }
  const accountId = typeof account === 'string' && account ? account : principal.accountId
  const historyDays = ctx.caller.historyDays ?? null
  const since =
    historyDays === null
      ? null
      : new Date(Math.floor((ctx.now() - historyDays * 86_400_000) / 1000) * 1000).toISOString().replace('.000Z', 'Z')
  async function run(using: readonly string[], calls: readonly Call[]): Promise<Results> {
    const res = await backend.call(
      principal,
      { using, methodCalls: calls.map(([n, a, id]) => [n, { accountId, ...a }, id]) },
      ctx.signal,
    )
    const out = new Map<string, Record<string, unknown>>()
    for (const [name, args, id] of res.methodResponses) {
      if (name === 'error') {
        const e = args as { type?: string; description?: string }
        throw new ToolError(`${e.type ?? 'error'}${e.description ? `: ${e.description}` : ''}`)
      }
      if (!out.has(id)) out.set(id, args as Record<string, unknown>)
    }
    return out
  }
  let maxObjectsInGet: Promise<number> | undefined
  return {
    accountId,
    principal,
    historyDays,
    since,
    run,
    async get(using, method, ids, args) {
      maxObjectsInGet ??= backend
        .session(principal, ctx.signal)
        .then((s) => (s.capabilities['urn:ietf:params:jmap:core'] as { maxObjectsInGet: number }).maxObjectsInGet)
      const size = await maxObjectsInGet
      const out: Record<string, unknown>[] = []
      for (let i = 0; i < ids.length; i += size) {
        const r = await run(using, [[method, { ...args, ids: ids.slice(i, i + size) }, 'g']])
        out.push(...(get(r, 'g').list as Record<string, unknown>[]))
      }
      return out
    },
  }
}

/** The emails the caller's history window shows; `emails` carry `receivedAt`. */
export const inWindow = (jmap: Jmap, emails: readonly Record<string, unknown>[]): Record<string, unknown>[] =>
  jmap.since === null ? [...emails] : emails.filter((e) => String(e.receivedAt) >= (jmap.since as string))

export const get = (r: Results, id: string): Record<string, unknown> => r.get(id) ?? {}

/** The set errors of a /set response, as one message; null when everything succeeded. */
export function setErrors(result: Record<string, unknown>): string | null {
  const parts: string[] = []
  for (const key of ['notCreated', 'notUpdated', 'notDestroyed'])
    if (isObject(result[key]))
      for (const [id, e] of Object.entries(
        result[key] as Record<string, { type?: string; description?: string; properties?: string[] }>,
      ))
        parts.push(
          `${id}: ${e.type}${e.properties?.length ? ` [${e.properties.join(', ')}]` : ''}${e.description ? ` (${e.description})` : ''}`,
        )
  return parts.length ? parts.join('; ') : null
}

/** The tools with the `account` argument. */
export const withAccount = (tools: readonly Tool[]): Tool[] =>
  tools.map((t) => ({
    ...t,
    run: t.run.bind(t),
    inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties, account: ACCOUNT_ARG } },
  }))
