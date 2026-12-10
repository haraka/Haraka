import net from 'node:net'
import { addressList, inAddressList } from '@haraka/core/public-net'
import type { MxHost, TlsPolicy, TlsPolicyMode } from '@haraka/queue'
import { mxMatches, type StsPolicy } from './mta-sts.ts'

export interface TlsSettings {
  /** The floor for every destination. */
  readonly mode: 'none' | 'opportunistic' | 'required' | 'verify'
  /** Domains that always get `verify` (v3 `force_tls_hosts`). */
  readonly verifyDomains: readonly string[]
  /** Domains that get no STARTTLS (v3 `no_tls_hosts`), unless MTA-STS or REQUIRETLS demand it. */
  readonly noTlsDomains: readonly string[]
  readonly mtaSts: boolean
  /** DANE (RFC 7672) through a validating resolver; the transport applies it per MX host. */
  readonly dane?: boolean
  readonly minVersion?: 'TLSv1.2' | 'TLSv1.3'
}

/** The source of a policy that is outbound.ini's `[tls] mode` alone: what a host list or a get_mx `tls` replaces. */
const FLOOR = 'config:outbound.ini'

const RANK: Record<TlsPolicyMode, number> = { none: 0, opportunistic: 1, required: 2, verify: 3, 'mta-sts': 4, dane: 5 }

/**
 * The per-message TLS policy before the `tls_policy` hook (06 M9): the strictest of the operator setting, the
 * domain's MTA-STS policy and the message's REQUIRETLS. An MTA-STS `testing` policy never blocks delivery, so it only
 * replaces a mode with cleartext fallback and keeps that fallback.
 */
export function basePolicy(
  domain: string,
  settings: TlsSettings,
  stsPolicy: StsPolicy | null,
  requireTls: boolean,
  tlsRequiredNo = false,
): TlsPolicy {
  // RFC 8689 §5: `TLS-Required: No` asks to ignore the recipient domain's TLS policies; REQUIRETLS overrides it
  const sts = tlsRequiredNo && !requireTls ? null : stsPolicy
  const d = domain.toLowerCase()
  const listed = settings.verifyDomains.includes(d) ? 'verify' : settings.noTlsDomains.includes(d) ? 'none' : null
  let mode: TlsPolicyMode = listed ?? settings.mode
  let source =
    tlsRequiredNo && !requireTls
      ? 'tls-required:no'
      : listed
        ? `config:${listed === 'verify' ? 'verify' : 'no_tls'}_domains`
        : FLOOR
  const stsActive = settings.mtaSts && sts !== null && sts.mode !== 'none'
  const enforcing = stsActive && sts.mode === 'enforce'
  if (stsActive && (enforcing || RANK[mode] < RANK.required)) {
    mode = 'mta-sts'
    source = 'mta-sts'
  }
  if (requireTls && RANK[mode] < RANK.verify) {
    mode = 'verify'
    source = 'requiretls'
  }
  return {
    mode,
    requireTls,
    source,
    ...(stsActive && {
      mtaSts: { id: sts.id, mode: sts.mode as 'enforce' | 'testing', mx: sts.mx, maxAge: sts.maxAge },
    }),
    ...(settings.minVersion && { minVersion: settings.minVersion }),
    fallbackToCleartext: !requireTls && (mode === 'opportunistic' || (mode === 'mta-sts' && !enforcing)),
  }
}

/**
 * `policy` made at least `mode` (v3 `todo.force_tls`): a mode that may fall back to cleartext gives way to a mandatory
 * one, which then allows no fallback.
 */
export function raiseTls(policy: TlsPolicy, mode: 'required' | 'verify', source: string): TlsPolicy {
  if (!policy.fallbackToCleartext && RANK[policy.mode] >= RANK[mode]) return policy
  return { ...policy, mode, source, fallbackToCleartext: false }
}

/** MX host names and addresses (CIDRs) of a TLS host list. */
export interface HostList {
  readonly names: ReadonlySet<string>
  readonly addresses: net.BlockList
}

/** v3 tls.ini `[outbound] force_tls_hosts` and `no_tls_hosts`, matched per MX by name and address. */
export interface TlsHostLists {
  readonly verify: HostList
  readonly noTls: HostList
}

export function hostList(entries: readonly string[]): HostList {
  const isAddress = (e: string) => net.isIP(e.split('/')[0] as string) !== 0
  return {
    names: new Set(entries.filter((e) => !isAddress(e)).map((e) => e.toLowerCase())),
    addresses: addressList(entries.filter(isAddress)),
  }
}

/**
 * The policy for one MX address (v3 hmail.js get_tls_mode): a verify-listed host gets at least `verify`; otherwise a
 * no-TLS-listed host, or the MX's own `tls`, replaces outbound.ini's mode when nothing stricter (a domain list, MTA-STS,
 * REQUIRETLS, a plugin) set the policy.
 */
export function hostPolicy(policy: TlsPolicy, lists: TlsHostLists | undefined, host: MxHost, ip: string): TlsPolicy {
  const on = (l: HostList | undefined) =>
    l !== undefined && (l.names.has(host.exchange.toLowerCase()) || inAddressList(l.addresses, ip))
  if (on(lists?.verify)) return raiseTls(policy, 'verify', 'config:verify_hosts')
  if (policy.source !== FLOOR) return policy
  const noTls = on(lists?.noTls)
  const mode = noTls ? 'none' : host.tls
  if (mode === undefined || mode === policy.mode) return policy
  return {
    ...policy,
    mode,
    source: noTls ? 'config:no_tls_hosts' : 'get_mx',
    fallbackToCleartext: mode === 'opportunistic',
  }
}

/** RFC 8461 §4.1/§5: under `enforce`, MX hosts the policy does not list are not tried; under `testing`, all are. */
export function filterMx(
  policy: TlsPolicy,
  hosts: readonly MxHost[],
): { readonly hosts: readonly MxHost[]; readonly unlisted: readonly string[] } {
  const sts = policy.mtaSts
  if (!sts) return { hosts, unlisted: [] }
  const unlisted = hosts.filter((h) => !mxMatches(sts.mx, h.exchange)).map((h) => h.exchange)
  if (sts.mode !== 'enforce') return { hosts, unlisted }
  return { hosts: hosts.filter((h) => mxMatches(sts.mx, h.exchange)), unlisted }
}
