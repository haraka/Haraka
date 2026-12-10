import type { TlsaRecord } from '@haraka/core'

/**
 * The per-message outbound TLS policy (06 M9), strictest wins: opportunistic → required → verify → MTA-STS → DANE →
 * REQUIRETLS. `required` insists on STARTTLS and accepts any certificate. Computed by the `tls_policy` transform before
 * each attempt and recorded per attempt for TLS-RPT.
 */
export type TlsPolicyMode = 'none' | 'opportunistic' | 'required' | 'verify' | 'mta-sts' | 'dane'

export interface TlsPolicy {
  readonly mode: TlsPolicyMode
  /** RFC 8689: the message carries REQUIRETLS; no cleartext fallback and the next hop must support REQUIRETLS. */
  readonly requireTls: boolean
  /** What set the mode (`mta-sts`, `dane`, `config:tls.ini`, a plugin name). */
  readonly source: string
  readonly mtaSts?: {
    readonly id: string
    readonly mode: 'enforce' | 'testing'
    readonly mx: readonly string[]
    readonly maxAge: number
  }
  readonly dane?: { readonly tlsa: readonly TlsaRecord[] }
  readonly minVersion?: 'TLSv1.2' | 'TLSv1.3'
  /** Allow delivery in cleartext when TLS fails under `opportunistic`. */
  readonly fallbackToCleartext: boolean
}

/** RFC 8460 result types. */
export type TlsFailureType =
  | 'starttls-not-supported'
  | 'certificate-host-mismatch'
  | 'certificate-expired'
  | 'certificate-not-trusted'
  | 'validation-failure'
  | 'tlsa-invalid'
  | 'dnssec-invalid'
  | 'dane-required'
  | 'sts-policy-fetch-error'
  | 'sts-policy-invalid'
  | 'sts-webpki-invalid'

export interface TlsAttempt {
  readonly at: number
  readonly mx: string
  readonly ip: string
  readonly policy: TlsPolicyMode
  readonly result: 'success' | 'failure' | 'cleartext'
  readonly failure?: TlsFailureType
  readonly version?: string
  readonly cipher?: string
  readonly group?: string
}
