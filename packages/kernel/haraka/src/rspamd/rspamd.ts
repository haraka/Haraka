import { assertHeaderField, type Cancellable, defineCheckFor, type MessageBody } from '#core'
import { readLimitedText } from '#core/public-net'
import { type Infer, schema } from '@haraka/config/schema'
import type { SmtpHooks, SmtpNeeds } from '../smtp/hooks.ts'

/** Cap on Rspamd JSON responses so a misconfigured or compromised worker cannot exhaust memory. */
export const MAX_RSPAMD_RESPONSE_BYTES = 1 << 20

export const rspamdConfigShape = {
  main: {
    /** The normal worker (`/checkv2`). */
    url: 'url=http://127.0.0.1:11333',
    /** The controller worker (`/learnspam`, `/learnham`). */
    controller_url: 'url=http://127.0.0.1:11334',
    /** The controller password, sent as the `Password` header. */
    password: 'secret?',
    /** One request to Rspamd may take this long. */
    timeout: 'duration=30s',
    /** Messages above this are not scanned (finding `action=skipped`). */
    max_size: 'bytes=20MB',
    /** Apply the `milter.add_headers` / `remove_headers` Rspamd returns (X-Spam, X-Rspamd-*). */
    headers: 'bool=true',
    /** Train from Junk moves (the store's `message_moved` hook). */
    learn: 'bool=true',
  },
} as const

export type RspamdConfig = Infer<typeof rspamdConfigShape>

/** Rspamd's actions with spaces as underscores: `no_action`, `greylist`, `add_header`, `rewrite_subject`, `soft_reject`, `reject`. */
export type RspamdAction =
  | 'no_action'
  | 'greylist'
  | 'add_header'
  | 'rewrite_subject'
  | 'soft_reject'
  | 'reject'
  | 'skipped'
  | 'error'

/** One entry of a `/checkv2` reply's `symbols`. */
export interface RspamdSymbol {
  readonly name?: string
  readonly score?: number
  readonly metric_score?: number
  readonly description?: string
  readonly options?: readonly string[]
}

/** The reply's `symbols` as Rspamd sent it: symbol name to its entry. */
export type RspamdSymbols = Readonly<Record<string, RspamdSymbol>>

interface CheckReply {
  readonly action?: string
  readonly score?: number
  readonly required_score?: number
  readonly symbols?: RspamdSymbols
  readonly milter?: {
    readonly add_headers?: Readonly<
      Record<string, string | { readonly value: string } | readonly { readonly value: string }[]>
    >
    readonly remove_headers?: Readonly<Record<string, number>>
  }
}

/** The SMTP facts Rspamd uses, as `/checkv2` request headers (Rspamd protocol docs). */
export interface ScanEnvelope {
  readonly ip: string
  readonly helo: string | null
  readonly from: string
  readonly rcpts: readonly string[]
  readonly queueId: string
  readonly user: string | null
}

/** One `/checkv2` call. Exported for the learn path and tests; the check is the usual entry. */
export async function scan(
  cfg: RspamdConfig['main'],
  env: ScanEnvelope,
  body: ReadableStream<Uint8Array>,
  signal?: Cancellable,
): Promise<CheckReply> {
  // Header values are byte strings: an SMTPUTF8 envelope goes as its UTF-8 bytes, where a wider character would throw
  const bytes = (v: string) => Buffer.from(v, 'utf8').toString('latin1')
  const headers = new Headers({ IP: env.ip, From: bytes(env.from), 'Queue-Id': env.queueId })
  if (env.helo) headers.set('Helo', bytes(env.helo))
  if (env.user) headers.set('User', bytes(env.user))
  for (const r of env.rcpts) headers.append('Rcpt', bytes(r))
  const sig = AbortSignal.any([AbortSignal.timeout(cfg.timeout), ...(signal ? [signal as AbortSignal] : [])])
  const res = await fetch(new URL('/checkv2', cfg.url), {
    method: 'POST',
    headers,
    body,
    redirect: 'error',
    duplex: 'half',
    signal: sig,
  } as RequestInit)
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`rspamd HTTP ${res.status}`)
  }
  return JSON.parse(await readLimitedText(res, MAX_RSPAMD_RESPONSE_BYTES, sig)) as CheckReply
}

const defineCheck = defineCheckFor<SmtpHooks<MessageBody>, SmtpNeeds<MessageBody>>()

const values = (v: string | { readonly value: string } | readonly { readonly value: string }[]): string[] =>
  typeof v === 'string' ? [v] : Array.isArray(v) ? v.map((x) => x.value) : [(v as { value: string }).value]

/**
 * Rspamd over its HTTP API (`/checkv2`), as a check: findings `action` (Rspamd's action, spaces as underscores), `score`, `required`, `symbols`
 * (the reply's map of symbol name to `{ name, score, metric_score, description, options }`; rules `symbols=NAME`
 * match each name, and `{}` when nothing was scanned). Defaults: `action=reject` → 550 5.7.1, `action=soft_reject` and `action=greylist`
 * → 451 4.7.1; `add_header`/`rewrite_subject` go to Junk through the `junk` policy. An unreachable Rspamd gives
 * `action=error` and no verdict, so mail keeps flowing (`action=error = tempfail` makes it strict).
 *
 * A scan also writes `required_score` to the same results entry, the key haraka-plugin-rspamd wrote for v3 plugins. It is
 * not a finding, so rules and policies cannot match on it.
 */
export const rspamdCheck = defineCheck<
  { action: RspamdAction; score: number; required: number; symbols: RspamdSymbols },
  'body',
  RspamdConfig,
  'data_post'
>({
  name: 'rspamd',
  phase: 'data_post',
  needs: ['body'],
  config: { file: 'rspamd.ini', schema: schema(rspamdConfigShape) },
  defaults: {
    'action=reject': 'reject 550 5.7.1 Message rejected as spam',
    'action=soft_reject': 'tempfail 451 4.7.1 Try again later',
    'action=greylist': 'tempfail 451 4.7.1 Greylisted, try again later',
  },
  async run(ctx, { body }) {
    const cfg = ctx.config.main
    const none = { score: 0, required: 0, symbols: {} }
    if (body.size > cfg.max_size) return { action: 'skipped', ...none }
    let reply: CheckReply
    try {
      reply = await scan(
        cfg,
        {
          ip: ctx.remote.ip,
          helo: ctx.session.hello?.host ?? null,
          from: ctx.txn.mailFrom?.address ?? '',
          rcpts: ctx.txn.rcpts.map((r) => r.address.address),
          queueId: ctx.txn.id,
          user: ctx.session.auth?.username ?? null,
        },
        body.stream({ edited: false }),
        ctx.signal,
      )
    } catch (err) {
      ctx.log.warn(`rspamd unavailable: ${(err as Error).message}`)
      return { action: 'error', ...none }
    }
    if (cfg.headers) {
      for (const name of Object.keys(reply.milter?.remove_headers ?? {})) ctx.headers.remove(name)
      for (const [name, v] of Object.entries(reply.milter?.add_headers ?? {})) {
        for (const value of values(v)) {
          try {
            assertHeaderField(name, value)
            ctx.headers.add(name, value)
          } catch {
            ctx.log.warn(`rspamd ignored invalid header ${JSON.stringify(name)}`)
          }
        }
      }
    }
    const action = (reply.action ?? 'no action').replaceAll(' ', '_') as RspamdAction
    const required = reply.required_score ?? 0
    ctx.results.add({ required_score: required })
    return { action, score: reply.score ?? 0, required, symbols: reply.symbols ?? {} }
  },
})

/** POSTs one message to `/learnspam` or `/learnham`; resolves to Rspamd's answer, or rejects. */
export async function learn(
  cfg: RspamdConfig['main'],
  kind: 'spam' | 'ham',
  body: ReadableStream<Uint8Array>,
  signal?: Cancellable,
): Promise<{ readonly success?: boolean; readonly error?: string }> {
  const headers = new Headers(cfg.password ? { Password: cfg.password } : {})
  const sig = AbortSignal.any([AbortSignal.timeout(cfg.timeout), ...(signal ? [signal as AbortSignal] : [])])
  const res = await fetch(new URL(`/learn${kind}`, cfg.controller_url), {
    method: 'POST',
    headers,
    body,
    redirect: 'error',
    duplex: 'half',
    signal: sig,
  } as RequestInit)
  let json: { success?: boolean; error?: string } = {}
  try {
    json = JSON.parse(await readLimitedText(res, MAX_RSPAMD_RESPONSE_BYTES, sig)) as {
      success?: boolean
      error?: string
    }
  } catch {
    // non-JSON or oversized controller body falls back to status-only handling below
  }
  // Rspamd answers 208 for a message it already learned
  if (!res.ok && res.status !== 208) throw new Error(`rspamd learn${kind} HTTP ${res.status}: ${json.error ?? ''}`)
  return json
}
