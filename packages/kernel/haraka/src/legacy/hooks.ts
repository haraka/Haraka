// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects are untyped
import { type Address, type Decision, discard, type RecordedDecision, reject, tempfail } from '@haraka/core'
import {
  type AddressShape,
  bounceParams,
  deferredParams,
  deliveredParams,
  type HMailItem,
  type LegacyResult,
  legacyDecision,
  mxHosts,
  toShape,
} from '@haraka/legacy'
import type { MxHost } from '@haraka/queue'
import * as constants from '@haraka/constants'
import { textKey } from '../lanes.ts'

const { cont, ok, deny, denysoft, delay, denydisconnect, denysoftdisconnect } = constants

/** The compat object v3 passes as a hook's second argument; the hook's context must carry it. */
export type V3Target = 'connection' | 'server' | 'hmail'

/**
 * One v3 hook's call: `plugin[method](next, <on>, params)` (plugins.js run_next_hook), and, where the hook's
 * `<hook>_respond` in v3 differs from the generic verdict mapping, how v3 read the verdict.
 */
export interface V3Signature {
  readonly on: V3Target
  /** v3's positional params, from the v4 hook arguments and the compat object. */
  readonly params: (args: readonly unknown[], on: any, shape: AddressShape) => unknown
  /** What `params` gives, for the hooks reference; needed unless params is `v3FirstArg` or `v3NoParams`. */
  readonly doc?: string
  /** The decision (or provided value) v3's `<hook>_respond` acted on; undefined continues. */
  readonly answer?: (r: LegacyResult, args: readonly unknown[]) => Decision | readonly MxHost[] | undefined
}

const v3Params = (params: Readonly<Record<string, string | true>>) => {
  const out: Record<string, string | null> = {}
  for (const [k, v] of Object.entries(params)) out[k] = v === true ? null : v
  return out
}

/**
 * v3 `deny` params (plugins.js run_next_hook): `[retval, msg, plugin, method, params, hook]`. A legacy refusal keeps
 * its own verdict; a native one maps back to the v3 constant its action and disconnect flag stand for.
 */
function denyParams(denied: RecordedDecision, verdicts: WeakMap<object, LegacyResult>): unknown[] {
  const v3 = verdicts.get(denied.decision)
  const d = denied.decision as { action: string; text?: unknown; disconnect?: boolean }
  const retval =
    v3?.retval ??
    (d.action === 'reject' ? (d.disconnect ? denydisconnect : deny) : d.disconnect ? denysoftdisconnect : denysoft)
  return [
    retval,
    v3 ? v3.msg : d.text,
    denied.decidedBy.plugin,
    v3?.method ?? denied.decidedBy.hook,
    null,
    denied.decidedBy.hook,
  ]
}

const seconds = (msg: unknown): number | undefined => {
  const n = Number.parseInt(String(msg), 10)
  return Number.isNaN(n) || n < 0 ? undefined : n
}

const lastRcpt = (txn: any) => txn.rcpt_to[txn.rcpt_to.length - 1]

/**
 * `next(OK, [Address, ...])` (connection.js as_targets): the targets, which the session checks. An array without an
 * address is reply text; an empty array expands to nothing.
 */
function asTargets(msg: unknown): readonly Address[] | undefined {
  if (!Array.isArray(msg)) return
  const isAddress = (a: any) => typeof a?.original === 'string' && typeof a.host === 'string'
  if (msg.length > 0 && !msg.some(isAddress)) return
  return msg
}

/** `next(OK, { lane, key })` (lanes.mjs choice_in): a plain object with either key. */
function laneChoice(msg: unknown): { lane?: string; key?: string } | undefined {
  if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return
  const { lane, key } = msg as { lane?: unknown; key?: unknown }
  if (!('lane' in msg) && !('key' in msg)) return
  return {
    ...(typeof lane === 'string' && { lane }),
    ...(key !== undefined && { key: textKey(key) }),
  }
}

/**
 * Every hook v3.4.2 runs (`run_hooks` in connection.js, server.js, logger.js, plugins.js and outbound/), with v3's
 * call shape. A v3 plugin's hook outside this table never ran in v3 and is not wrapped. Compat objects are built from
 * the v4 hook context: a session's Connection, the server, or an HMailItem over the delivery attempt.
 */
export const v3FirstArg = (args: readonly unknown[]): unknown => args[0]
export const v3NoParams = (): undefined => undefined

export function v3Hooks(verdicts: WeakMap<object, LegacyResult>): Readonly<Record<string, V3Signature>> {
  const first = v3FirstArg
  const none = v3NoParams
  const conn = (params: V3Signature['params'] = first, doc?: string): V3Signature => ({
    on: 'connection',
    params,
    ...(doc && { doc }),
  })
  const server = (params: V3Signature['params'] = first, doc?: string): V3Signature => ({
    on: 'server',
    params,
    ...(doc && { doc }),
  })
  const theServer = (_args: readonly unknown[], s: unknown) => s
  return {
    init_master: server(theServer, 'the server object'),
    init_child: server(theServer, 'the server object'),
    init_http: server(),
    init_wss: server(),
    // v3 passes the logger; v4 never runs `log` for v3 plugins (they log through the v3 logger)
    log: server(),
    connect_init: conn(),
    lookup_rdns: conn(),
    connect: conn(),
    capabilities: conn(),
    unrecognized_command: conn((args) => [args[0], args[1]], '`[verb, rest]`'),
    helo: conn(),
    ehlo: conn(),
    vrfy: conn(),
    noop: conn(),
    rset: conn(),
    quit: conn(),
    mail: conn(
      (args, c, shape) => [toShape(c.transaction.mail_from, shape), v3Params(args[1] as Record<string, string | true>)],
      '`[from, esmtp_params]`',
    ),
    rcpt: {
      ...conn(
        (args, c, shape) => [
          toShape(lastRcpt(c.transaction), shape),
          v3Params((args[0] as { params: Record<string, string | true> }).params),
        ],
        '`[rcpt, esmtp_params]`',
      ),
      // connection.js rcpt_respond: OK may give the recipient's targets, or name its lane and key; neither is reply text
      answer: (r) => {
        if (r.retval !== ok) return legacyDecision('rcpt', r)
        const targets = asTargets(r.msg)
        if (targets !== undefined) return { action: 'accept', targets }
        const choice = laneChoice(r.msg)
        return choice === undefined ? legacyDecision('rcpt', r) : { action: 'accept', ...choice }
      },
    },
    // the recipient the client sent, which an expansion replaced in rcpt_to by its targets
    rcpt_ok: conn((args, _c, shape) => toShape((args[0] as { address: unknown }).address, shape), 'the recipient'),
    data: conn(),
    data_post: conn(),
    max_data_exceeded: conn(),
    queue: conn(),
    queue_outbound: conn(),
    queue_ok: conn((args) => (args[0] as { text?: string } | undefined)?.text, 'the queue reply text'),
    reset_transaction: conn(),
    disconnect: conn(),
    deny: conn(
      (args) => denyParams(args[0] as RecordedDecision, verdicts),
      '`[retval, msg, plugin, method, params, hook]`',
    ),
    // v3 ran it on `{ transaction }` (outbound/index.js send_trans_email): a session's Connection carries the same, and
    // generated mail gets that object (legacy/outbound.ts)
    pre_send_trans_email: conn(none),
    send_email: {
      on: 'hmail',
      params: none,
      // hmail.js send_email_respond: only DELAY changes anything; every other verdict goes on to get_mx
      answer: (r) =>
        r.retval === delay
          ? tempfail(451, '4.4.7', `delayed by ${r.plugin}`, { retryAfter: seconds(r.msg) ?? 0 })
          : undefined,
    },
    get_mx: {
      on: 'hmail',
      params: first,
      // hmail.js get_mx_respond
      answer: (r, args) => {
        const domain = args[0] as string
        if (r.retval === ok) return mxHosts(r.msg, domain)
        if (r.retval === deny) return reject(550, '5.1.2', `No MX for ${domain}`)
        if (r.retval === denysoft) return tempfail(450, '4.1.2', `Temporary MX lookup error for ${domain}`)
        return undefined
      },
    },
    deferred: {
      on: 'hmail',
      params: (args, h: HMailItem) => deferredParams(h, args[0] as { delayMs: number; error: string }),
      doc: '`{ delay, err }`: seconds until the retry, the error text',
      // hmail.js deferred_respond: CONT keeps the delay, DENYSOFT <seconds> replaces it, any other verdict drops the mail
      answer: (r) => {
        if (r.retval === cont) return undefined
        if (r.retval !== denysoft) return discard(`deferred: ${r.plugin} answered ${constants.translate(r.retval)}`)
        const s = seconds(r.msg)
        return s === undefined ? undefined : tempfail(451, '4.4.7', `retry in ${s}s`, { retryAfter: s })
      },
    },
    bounce: {
      on: 'hmail',
      params: (args, h: HMailItem, shape) => bounceParams(h, args[0] as never, args[1] as never, shape),
      doc: 'an Error with the reply text and `bounced_rcpt`',
      // hmail.js bounce_respond: any verdict but CONT sends no bounce
      answer: (r) => (r.retval === cont ? undefined : discard(`bounce: ${r.plugin} suppressed the DSN`)),
    },
    delivered: {
      on: 'hmail',
      params: (args, h: HMailItem, shape) => deliveredParams(h, args[0] as never, shape),
      doc: '`[host, ip, response, delay, port, mode, ok_recips, secured, authenticated]`',
    },
  }
}
