// biome-ignore-all lint/suspicious/noExplicitAny: v3 hmail and get_mx answers are untyped
import { Address } from '@haraka/email-address'
import type { DeliveryAttempt, DeliveryReport, MxHost, QueueItem, QueueRecipient } from '#queue'
import { HarakaMx } from '@haraka/net-utils'
import Notes from '@haraka/notes'
import { type AddressShape, toShape } from './address.ts'
import type { LegacyHMailItem, LegacyLogMethods } from './compat.ts'
import { addLogMethods } from './logger.ts'

/**
 * An address a queue item carries that is no address even in postel mode (a redirect target that is none, a v3
 * plugin's bad address): no v3 hook can see the item, so it is bounced for good (RFC 3463 X.1.3, X.1.7 for a sender).
 */
export class InvalidQueueAddress extends Error {
  readonly role: 'sender' | 'recipient'
  readonly address: string
  constructor(role: 'sender' | 'recipient', address: string, reason: unknown) {
    super(`Invalid ${role} address in queue: <${address}>: ${(reason as Error).message}`)
    this.role = role
    this.address = address
  }
}

/**
 * Parsed in postel mode: the address is in the queue already (accepted by the server, written by an SRS forward, read
 * from a v3 queue file), and v3 delivered these without parsing, so a local part over 64 octets is not refused again.
 */
const address = (a: { readonly address: string }, shape: AddressShape, role: InvalidQueueAddress['role']) => {
  try {
    return toShape(new Address(`<${a.address}>`, { postel: true }), shape) as Address
  } catch (err) {
    throw new InvalidQueueAddress(role, a.address, err)
  }
}

/**
 * v3's `HMailItem` (outbound/hmail.js) as outbound hooks see it, over one delivery attempt of a v4 queue item. Named
 * HMailItem: plugins and loggers identify it by constructor name. The queue item is immutable, so `todo.notes` edits
 * last for this attempt only.
 */
// The log methods are installed on the prototype below.
export interface HMailItem extends LegacyLogMethods {}
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: the interface declares the prototype's log methods
export class HMailItem implements LegacyHMailItem {
  readonly item: QueueItem
  readonly todo: LegacyHMailItem['todo']
  /** v3 counts failed attempts; `temp_fail` raises it before the `deferred` hook runs. */
  num_failures: number
  /** v4 queue items are not one readable file per message (rename leases, memory and Postgres stores). */
  readonly path = null
  readonly filename: string
  readonly notes: InstanceType<typeof Notes>
  /** v3 sets it in `_bounce`; the `bounce` params builder fills it. */
  bounce_error: Error | null = null

  constructor(attempt: DeliveryAttempt, shape: AddressShape) {
    const item = attempt.item
    this.item = item
    this.filename = item.id
    this.num_failures = attempt.attempt - 1
    this.notes = new Notes(structuredClone(item.notes))
    this.todo = {
      queue_time: item.queuedAt,
      domain: item.destination.domain,
      mail_from: address(item.mailFrom, shape, 'sender'),
      rcpt_to: item.rcpts
        .filter((r) => r.status === 'pending' || r.status === 'deferred')
        .map((r) => address(r.address, shape, 'recipient')),
      notes: this.notes,
      uuid: item.id,
      force_tls: false,
    }
  }
}
addLogMethods(HMailItem, 'outbound')

const hmails = new WeakMap<DeliveryAttempt, Map<AddressShape, HMailItem>>()

/** One HMailItem per attempt and address shape, so a plugin's `todo.notes` edits reach its later hooks. */
export function hmailFor(attempt: DeliveryAttempt, shape: AddressShape): HMailItem {
  const byShape = hmails.get(attempt) ?? new Map<AddressShape, HMailItem>()
  hmails.set(attempt, byShape)
  const hmail = byShape.get(shape) ?? new HMailItem(attempt, shape)
  byShape.set(shape, hmail)
  return hmail
}

/** v3 `deferred` params (hmail.js temp_fail): delay in seconds, the error text. */
export function deferredParams(hmail: HMailItem, info: { delayMs: number; error: string }) {
  hmail.num_failures = hmail.item.attempts + 1
  return { delay: info.delayMs / 1000, err: info.error }
}

/** v3 `bounce` params (hmail.js _bounce): an Error with the reply text and the bounced recipients. */
export function bounceParams(
  hmail: HMailItem,
  error: { code: number; enhanced?: string; lines: readonly string[] },
  rcpts: readonly QueueRecipient[],
  shape: AddressShape,
): Error {
  const err = Object.assign(new Error([error.code, error.enhanced, ...error.lines].filter(Boolean).join(' ')), {
    bounced_rcpt: rcpts.map((r) => address(r.address, shape, 'recipient')),
  })
  hmail.bounce_error = err
  return err
}

/** v3 `delivered` params (hmail.js delivered): `[host, ip, response, delay, port, mode, ok_recips, secured, authenticated]`. */
export function deliveredParams(hmail: HMailItem, report: DeliveryReport, shape: AddressShape): unknown[] {
  return [
    report.host,
    report.ip,
    report.response.lines.join(' '),
    (Date.now() - hmail.todo.queue_time) / 1000,
    report.port,
    report.mode,
    report.delivered.map((r) => address(r.address, shape, 'recipient')),
    report.secured,
    report.authenticated,
  ]
}

/**
 * A v3 `get_mx` OK answer (an MX object, an array, `host`, `host:port`, `[ip]:port`, `smtp://` or `lmtp://` URLs) as
 * v4 MX hosts, through v3's own HarakaMx (hmail.js get_mx_respond).
 */
export function mxHosts(answer: unknown, domain: string): MxHost[] {
  return (Array.isArray(answer) ? answer : [answer]).map((a) => mxHost(a, domain))
}

/** One get_mx answer as a v4 MX host. */
export function mxHost(answer: unknown, domain: string): MxHost {
  const mx = new HarakaMx(answer as ConstructorParameters<typeof HarakaMx>[0], domain) as Record<string, any>
  if (typeof mx.exchange !== 'string' || mx.exchange === '') {
    throw new Error(`get_mx answered OK without an exchange: ${JSON.stringify(answer)}`)
  }
  if (mx.path !== undefined) throw new Error(`get_mx: LMTP to a unix socket (${mx.path}) is not supported`)
  // v3's queue/smtp_bridge relayed with the client's password; v4 keeps none, so the plugin's answer lacks it
  if (mx.auth_user !== undefined && (mx.auth_pass == null || mx.auth_pass === ''))
    throw new Error(`get_mx: auth_user ${mx.auth_user} has no auth_pass (v4 keeps no client password)`)
  const lmtp = mx.using_lmtp === true
  const port = Number(mx.port) || (lmtp ? 24 : 25)
  return {
    exchange: mx.exchange,
    priority: Number(mx.priority) || 0,
    port,
    lmtp,
    fromDns: false,
    ...(mx.auth_user !== undefined && {
      auth: {
        user: String(mx.auth_user),
        pass: String(mx.auth_pass ?? ''),
        ...(mx.auth_type !== undefined && { mechanism: String(mx.auth_type).toUpperCase() }),
      },
    }),
    ...(mx.bind !== undefined && { bindIp: String(mx.bind) }),
    ...tlsOf(mx),
  }
}

const V3_TLS = new Map<string, NonNullable<MxHost['tls']>>([
  ['none', 'none'],
  ['opportunistic', 'opportunistic'],
  ['required', 'required'],
  ['verified', 'verify'],
])

/** v3 `mx.tls` as tls_socket.get_tls_mode reads it; any other value leaves outbound.ini's mode. */
function tlsOf(mx: Record<string, unknown>): { tls?: MxHost['tls'] } {
  const tls = V3_TLS.get(String(mx.tls).toLowerCase())
  return tls ? { tls } : {}
}
