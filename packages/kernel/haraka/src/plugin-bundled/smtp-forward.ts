import { v3True } from '@haraka/config/schema'
import {
  definePluginFor,
  type Address,
  type Logger,
  type Reply,
  reject,
  type HookCtx,
  type MessageBody,
  type StandardSchemaV1,
  tempfail,
} from '#core'
import type { SmtpHooks } from '../smtp/hooks.ts'
import { hostList, type HostList, SmtpClient } from '#outbound'
import { failed, type Outcome, openDownstream, TLS_MODES, type TlsMode } from './downstream.ts'
import type { MxHost, OutboundHooks } from '#queue'

/** One route: `[main]`, or a `[domain]` / `[user@domain]` section with `[main]` filling the keys it leaves out. */
export interface ForwardRoute {
  readonly host: string
  readonly port: number
  /** v3 `tls`, else `enable_tls` (`true` opportunistic); unset in a route section, `[main]`'s applies. */
  readonly tls?: TlsMode
  readonly enable_outbound: boolean
  readonly auth_user: string
  readonly auth_pass: string
}

export interface ForwardConfig {
  readonly main: ForwardRoute & {
    readonly tls: TlsMode
    readonly check_sender: boolean
    readonly check_recipient: boolean
    readonly one_message_per_rcpt: boolean
    readonly domain_selector: 'rcpt_to' | 'mail_from'
    readonly connect_timeout: number
  }
  readonly tls: {
    readonly rejectUnauthorized: boolean
    readonly minVersion?: 'TLSv1.2' | 'TLSv1.3'
    readonly no_tls_hosts: HostList
    readonly force_tls_hosts: HostList
  }
  readonly routes: ReadonlyMap<string, ForwardRoute>
}

const bool = (v: unknown, fallback: boolean) => (v === undefined || v === '' ? fallback : v3True(v))
const str = (v: unknown) => (v === undefined || v === '' ? undefined : String(v))
const list = (v: unknown): readonly string[] => (Array.isArray(v) ? v.map(String) : v === undefined ? [] : [String(v)])

/** v3 tls_socket.get_tls_mode: `tls` wins over the deprecated `enable_tls`; the schema refuses an unknown `tls`. */
function tlsOf(section: Record<string, unknown>): TlsMode | undefined {
  const tls = str(section.tls)
  if (tls !== undefined) return tls.toLowerCase() as TlsMode
  if (str(section.enable_tls) === undefined) return undefined
  return bool(section.enable_tls, false) ? 'opportunistic' : 'none'
}

function route(section: Record<string, unknown>, base: ForwardRoute): ForwardRoute {
  const tls = tlsOf(section)
  return {
    host: str(section.host) ?? base.host,
    port: section.port === undefined ? base.port : Number(section.port),
    ...(tls && { tls }),
    enable_outbound: bool(section.enable_outbound, base.enable_outbound),
    auth_user: str(section.auth_user) ?? base.auth_user,
    auth_pass: str(section.auth_pass) ?? base.auth_pass,
  }
}

/**
 * smtp_forward.ini as v3 read it: `[main]` keys may also sit at the top (haraka-config puts them in main), `[tls]`
 * overrides, and every other section is a per-domain (or per-address) route.
 */
export const forwardSchema: StandardSchemaV1<unknown, ForwardConfig> = {
  '~standard': {
    version: 1,
    vendor: 'haraka',
    validate(input) {
      const ini = (input ?? {}) as Record<string, Record<string, unknown>>
      const m = ini.main ?? {}
      const t = ini.tls ?? {}
      const port = Number(m.port ?? 25)
      if (!Number.isInteger(port) || port < 1 || port > 65535) return { issues: [{ message: `bad port ${m.port}` }] }
      for (const [name, section] of Object.entries(ini)) {
        const tls = str(section.tls)
        if (name !== 'tls' && tls !== undefined && !TLS_MODES.includes(tls.toLowerCase())) {
          return { issues: [{ message: `bad tls=${tls} in [${name}]` }] }
        }
      }
      const main = route(m, {
        host: '',
        port,
        enable_outbound: false,
        auth_user: '',
        auth_pass: '',
      })
      const routes = new Map<string, ForwardRoute>()
      for (const [name, section] of Object.entries(ini)) {
        if (name !== 'main' && name !== 'tls') routes.set(name.toLowerCase(), route(section, main))
      }
      const minVersion = str(t.minVersion)
      return {
        value: {
          main: {
            ...main,
            // credentials and mail never go in cleartext to a peer that offers STARTTLS unless `tls=none` asks for it
            tls: main.tls ?? 'opportunistic',
            check_sender: bool(m.check_sender, false),
            check_recipient: bool(m.check_recipient, false),
            one_message_per_rcpt: bool(m.one_message_per_rcpt, false),
            domain_selector: m.domain_selector === 'mail_from' ? 'mail_from' : 'rcpt_to',
            connect_timeout: Number(m.connect_timeout ?? 30),
          },
          tls: {
            rejectUnauthorized: bool(t.rejectUnauthorized, false),
            ...(minVersion === 'TLSv1.2' || minVersion === 'TLSv1.3' ? { minVersion } : {}),
            no_tls_hosts: hostList(list(t.no_tls_hosts)),
            force_tls_hosts: hostList(list(t.force_tls_hosts)),
          },
          routes,
        },
      }
    },
  },
}

/** The route for a transaction (`get_config`): by sender address, then domain (mail_from), or the first recipient's domain. */
export function routeFor(cfg: ForwardConfig, from: Address | null, rcpts: readonly Address[]): ForwardRoute {
  if (cfg.main.domain_selector === 'mail_from') {
    if (from === null) return cfg.main
    return cfg.routes.get(from.address.toLowerCase()) ?? cfg.routes.get(String(from.host).toLowerCase()) ?? cfg.main
  }
  const first = rcpts[0]?.host?.toLowerCase()
  return (first && cfg.routes.get(first)) || cfg.main
}

const nextHop = (r: ForwardRoute) => `${r.host}:${r.port}`

/** One downstream session per transaction; each recipient batch is one downstream transaction. */
async function forward(
  cfg: ForwardConfig,
  r: ForwardRoute,
  envelope: { from: string; rcpts: readonly string[] },
  body: () => ReadableStream<Uint8Array>,
  opts: { helo: string; log: Logger; signal: AbortSignal },
): Promise<Outcome> {
  const client = await openDownstream(cfg, r, opts)
  if (!(client instanceof SmtpClient)) return client
  const out = await transactions(client, cfg, envelope, body).catch(failed)
  void client.quit()
  return out
}

async function transactions(
  client: SmtpClient,
  cfg: ForwardConfig,
  envelope: { from: string; rcpts: readonly string[] },
  body: () => ReadableStream<Uint8Array>,
): Promise<Outcome> {
  const batches = cfg.main.one_message_per_rcpt ? envelope.rcpts.map((a) => [a]) : [envelope.rcpts]
  let last: Reply | null = null
  for (const [i, rcpts] of batches.entries()) {
    if (i > 0) await client.reset()
    const res = await client.transaction(
      { from: envelope.from, mailParams: {}, rcpts: rcpts.map((address) => ({ address, params: {} })) },
      body(),
      { everyRcpt: true },
    )
    // v3: the first refused command refuses the whole transaction
    const refused = [res.mail, ...res.rcpts, ...(res.final ? [res.final] : [])].find((x) => x.code >= 400)
    if (refused) return { ok: false, temporary: refused.code < 500, reply: refused }
    last = res.final
  }
  return { ok: true, reply: last as Reply }
}

const LOCAL_SENDER = 'smtp_forward.local_sender'
const NEXT_HOP = 'smtp_forward.next_hop'

/**
 * Native `queue/smtp_forward` (v3 semantics, smtp_forward.ini unchanged): at queue time the transaction goes to the
 * forward host of its route, and the downstream reply becomes ours. `check_sender` refuses a forwarded domain as sender
 * from a client without relaying; `check_recipient` accepts the routed domains and defers recipients whose route
 * differs from the transaction's first ("Split transaction, retry soon"). One connection per transaction.
 */
export function smtpForwardPlugin() {
  return definePluginFor<SmtpHooks<MessageBody> & OutboundHooks>()<ForwardConfig>({
    name: 'queue/smtp_forward',
    config: { file: 'smtp_forward.ini', schema: forwardSchema },
    hooks: {
      mail(ctx, from) {
        if (!ctx.config.main.check_sender || from.isNull()) return
        if (!ctx.config.routes.has(String(from.host).toLowerCase())) return
        ctx.txn.notes.legacy[LOCAL_SENDER] = true
        if (!ctx.session.relaying) {
          ctx.results.add({ fail: 'mail_from!spoof' })
          return reject(550, '5.7.1', 'Spoofed MAIL FROM')
        }
        ctx.results.add({ pass: 'mail_from' })
      },
      rcpt(ctx, rcpt) {
        const cfg = ctx.config
        if (!cfg.main.check_recipient || rcpt.address.host === null) return
        const notes = ctx.txn.notes.legacy
        if (ctx.session.relaying && notes[LOCAL_SENDER] === true) return { action: 'accept' }
        const r = cfg.routes.get(rcpt.address.host.toLowerCase())
        if (r === undefined) return
        const hop = nextHop(r)
        if (notes[NEXT_HOP] === undefined) notes[NEXT_HOP] = hop
        if (notes[NEXT_HOP] !== hop) {
          ctx.results.add({ pass: 'rcpt_to.split' })
          return tempfail(450, '4.4.0', 'Split transaction, retry soon')
        }
        ctx.results.add({ pass: 'rcpt_to' })
        return { action: 'accept' }
      },
      queue: queueForward,
      queue_outbound: queueForward,
      /**
       * v3 get_mx: relayed mail the forward did not take goes to the route of its domain (or sender) instead of MX,
       * with the route section's own `tls` (#3678); without one, outbound's mode applies.
       */
      get_mx(ctx, domain) {
        const cfg = ctx.config
        const item = ctx.delivery.item
        const key = (cfg.main.domain_selector === 'mail_from' ? String(item.mailFrom.host) : domain).toLowerCase()
        const r = cfg.routes.get(key)
        if (r === undefined) return
        const mx: MxHost = {
          exchange: r.host,
          priority: 0,
          port: r.port,
          lmtp: false,
          fromDns: false,
          ...(r.tls && { tls: r.tls === 'verified' ? 'verify' : r.tls }),
          ...(r.auth_user ? { auth: { user: r.auth_user, pass: r.auth_pass } } : {}),
        }
        return [mx]
      },
    },
  })
}

type QueueCtx = HookCtx<SmtpHooks<MessageBody>, 'queue', ForwardConfig>

async function queueForward(ctx: QueueCtx) {
  const cfg = ctx.config
  const txn = ctx.txn
  const wants = (txn.notes.legacy.queue as { wants?: string } | undefined)?.wants
  if (wants && wants !== 'smtp_forward') return
  const rcpts = txn.rcpts.filter((r) => r.status === 'accepted').map((r) => r.address)
  const r = routeFor(cfg, txn.mailFrom, rcpts)
  if (ctx.session.relaying && !r.enable_outbound) return
  if (!r.host) return
  ctx.log.info(`forwarding to ${nextHop(r)}`)
  const out = await forward(
    cfg,
    r,
    { from: (txn.mailFrom as Address).address, rcpts: rcpts.map((a) => a.address) },
    () => (txn.body as NonNullable<typeof txn.body>).stream(),
    { helo: ctx.session.local.host, log: ctx.log, signal: ctx.signal },
  )
  const text = out.reply.lines.join(' ')
  if (out.ok) {
    ctx.results.add({ pass: text })
    return { id: String(txn.id), text }
  }
  ctx.results.add({ fail: `${out.reply.code} ${text}` })
  return out.temporary
    ? tempfail(out.reply.code, out.reply.enhanced ?? '4.4.0', out.reply.lines)
    : reject(out.reply.code, out.reply.enhanced ?? '5.0.0', out.reply.lines)
}
