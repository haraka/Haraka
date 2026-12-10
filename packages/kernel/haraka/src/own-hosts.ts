import { X509Certificate } from 'node:crypto'
import type { CertStore, OwnHost, TlsCredentials } from '@haraka/core'

/**
 * This server's own host names: config/me, the hosts a mount is limited to (the static site's), and every name on the
 * certificate it presents for the host (tls.ini's, wildcards included, and ACME's, which cover each onboarded
 * domain's client hosts). Over HTTPS a browser reaches no other name without a certificate warning.
 */
export function ownHosts(opts: {
  readonly me: string
  readonly mountHosts: () => Iterable<string>
  readonly certStore: Pick<CertStore, 'lookup'>
}): OwnHost {
  const me = opts.me.toLowerCase()
  // a store may hand out the same credentials for every lookup: parse each certificate once
  const parsed = new WeakMap<TlsCredentials, X509Certificate | null>()
  const certificate = (creds: TlsCredentials) => {
    let x509 = parsed.get(creds)
    if (x509 === undefined) {
      try {
        x509 = new X509Certificate(creds.cert)
      } catch {
        x509 = null
      }
      parsed.set(creds, x509)
    }
    return x509
  }
  return async (host) => {
    if (host === me) return true
    for (const h of opts.mountHosts()) if (h === host) return true
    const creds = await opts.certStore.lookup(host)
    return creds !== null && certificate(creds)?.checkHost(host) !== undefined
  }
}
