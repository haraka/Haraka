import { encodeOrcpt, encodeXtext } from './dsn.ts'
import type { PeerCapabilities } from './extensions.ts'
import type { EsmtpParams, RecipientDsn, TlsInfo } from './protocol.ts'

/** The fields of `haraka/queue`'s `TlsPolicy` the client acts on (structural, so smtp does not depend on queue). */
export interface ClientTlsPolicy {
  readonly mode: 'none' | 'opportunistic' | 'required' | 'verify' | 'mta-sts' | 'dane'
  readonly requireTls: boolean
  readonly mtaSts?: { readonly mode: 'enforce' | 'testing' }
}

export type TlsFailure = 'starttls-not-supported' | 'certificate-not-trusted' | 'validation-failure' | 'dane-required'

/**
 * What to do next on this connection for this message (06 M9). Evaluated per message: a reused connection that does
 * not satisfy the next message's policy must not carry it.
 * - `starttls`: send STARTTLS now;
 * - `proceed`: deliver; `report` is the TLS-RPT result for the attempt (RFC 8460);
 * - `fail`: do not deliver here; `report` says why (`starttls-not-supported`, `certificate-not-trusted`, ...).
 */
export type TlsStep =
  | { readonly step: 'starttls' }
  | { readonly step: 'proceed'; readonly report: 'success' | 'cleartext' | TlsFailure }
  | { readonly step: 'fail'; readonly report: TlsFailure }

export function planTls(policy: ClientTlsPolicy, caps: PeerCapabilities, tls: TlsInfo | null): TlsStep {
  const enforcing =
    policy.requireTls ||
    policy.mode === 'required' ||
    policy.mode === 'verify' ||
    policy.mode === 'dane' ||
    (policy.mode === 'mta-sts' && policy.mtaSts?.mode !== 'testing')
  if (!tls) {
    if (policy.mode !== 'none' && caps.has('STARTTLS')) return { step: 'starttls' }
    if (enforcing) return { step: 'fail', report: 'starttls-not-supported' }
    return { step: 'proceed', report: policy.mode === 'none' ? 'cleartext' : 'starttls-not-supported' }
  }
  // DANE validates against TLSA records, not WebPKI; that check belongs to the DANE resolver (not here)
  if (policy.mode === 'dane') return { step: 'fail', report: 'dane-required' }
  const checksCert = policy.mode === 'verify' || policy.mode === 'mta-sts' || policy.requireTls
  if (checksCert && !tls.verified) {
    return enforcing
      ? { step: 'fail', report: 'certificate-not-trusted' }
      : { step: 'proceed', report: 'certificate-not-trusted' }
  }
  // RFC 8689 §4.2.1: a REQUIRETLS message goes only to a hop that offers REQUIRETLS
  if (policy.requireTls && !caps.has('REQUIRETLS')) return { step: 'fail', report: 'validation-failure' }
  return { step: 'proceed', report: 'success' }
}

export interface OutboundMessage {
  readonly size: number
  /** The body has 8-bit bytes (needs 8BITMIME). */
  readonly eightBit: boolean
  /** An address or header is UTF-8 (needs SMTPUTF8, RFC 6531). */
  readonly utf8: boolean
  readonly requireTls?: boolean
  readonly dsn?: { readonly ret?: 'FULL' | 'HDRS'; readonly envid?: string }
}

/** A reason this peer cannot take the message, as the DSN status it bounces with. */
export interface Unsendable {
  readonly error: true
  readonly permanent: boolean
  readonly enhanced: `${4 | 5}.${number}.${number}`
  readonly text: string
}

/** MAIL parameters for this peer: SIZE, BODY, SMTPUTF8, DSN RET/ENVID, REQUIRETLS, only where offered. */
export function mailParams(caps: PeerCapabilities, msg: OutboundMessage): EsmtpParams | Unsendable {
  const params: Record<string, string | true> = {}
  const size = caps.get('SIZE')
  if (size) {
    const max = Number(size[0] ?? 0)
    if (max > 0 && msg.size > max) {
      return {
        error: true,
        permanent: true,
        enhanced: '5.3.4',
        text: `message size ${msg.size} exceeds the peer limit ${max}`,
      }
    }
    params.SIZE = String(msg.size)
  }
  if (msg.eightBit) {
    // RFC 6152: no 8BITMIME means the 8-bit body needs a downgrade this client does not do
    if (!caps.has('8BITMIME'))
      return { error: true, permanent: true, enhanced: '5.6.3', text: 'peer does not accept 8-bit data' }
    params.BODY = '8BITMIME'
  }
  if (msg.utf8) {
    if (!caps.has('SMTPUTF8'))
      return { error: true, permanent: true, enhanced: '5.6.7', text: 'peer does not accept UTF-8 addresses' }
    params.SMTPUTF8 = true
  }
  if (caps.has('DSN') && msg.dsn) {
    if (msg.dsn.ret) params.RET = msg.dsn.ret
    if (msg.dsn.envid) params.ENVID = encodeXtext(msg.dsn.envid)
  }
  if (msg.requireTls) params.REQUIRETLS = true
  return params
}

/** RCPT parameters: NOTIFY and ORCPT when the peer offers DSN (RFC 3461); `utf8`: MAIL carries SMTPUTF8. */
export function rcptParams(caps: PeerCapabilities, dsn: RecipientDsn | undefined, utf8 = false): EsmtpParams {
  if (!dsn || !caps.has('DSN')) return {}
  const params: Record<string, string> = {}
  if (dsn.notify) params.NOTIFY = dsn.notify.join(',')
  if (dsn.orcpt) params.ORCPT = encodeOrcpt(dsn.orcpt, utf8)
  return params
}
