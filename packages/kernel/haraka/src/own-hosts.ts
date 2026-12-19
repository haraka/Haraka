import { X509Certificate } from 'node:crypto'
import type { CertStore, LocalDomainOf, OwnHost, TlsCredentials } from '#core'

/** How long a local-domain answer stands before the directory is asked again for the host. */
const LOCAL_TTL_MS = 60_000
/** Hosts with a remembered answer; past it the answers start over, so forged Host headers cannot grow it. */
const LOCAL_MAX = 10_000

/**
 * `domain` asked at most once per host per `LOCAL_TTL_MS`. It runs on every request whose Host nothing else names
 * (each JMAP and MCP request behind a reverse proxy that rewrites Host), so it must not reach the directory each time.
 */
function rememberedLocal(
  domain: (host: string) => Promise<boolean>,
  now: () => number,
): (host: string) => Promise<boolean> {
  const answers = new Map<string, { readonly at: number; readonly own: Promise<boolean> }>()
  return (host) => {
    const hit = answers.get(host)
    if (hit && now() - hit.at < LOCAL_TTL_MS) return hit.own
    if (answers.size >= LOCAL_MAX) answers.clear()
    // fail closed: a directory that cannot answer leaves the host to public_url and the configured title
    const own = domain(host).catch(() => false)
    answers.set(host, { at: now(), own })
    return own
  }
}

/**
 * The local mail domain a request host belongs to: the host itself or its longest parent that is one, else null. It
 * remembers answers as `ownHosts` does, so a page per request never reaches the directory each time.
 */
export function localDomainOf(domain: (host: string) => Promise<boolean>, now: () => number = Date.now): LocalDomainOf {
  const local = rememberedLocal(domain, now)
  return async (host) => {
    let name = host.toLowerCase().replace(/\.$/, '')
    while (name !== '') {
      if (await local(name)) return name
      const dot = name.indexOf('.')
      name = dot < 0 ? '' : name.slice(dot + 1)
    }
    return null
  }
}

/**
 * This server's own host names: config/me, the hosts a mount is limited to (the static site's), every name on the
 * certificate it presents for the host (tls.ini's, wildcards included, and ACME's, which cover each onboarded
 * domain's client hosts), and the local mail domains (a tenant's bare domain, also where no certificate covers it:
 * plain HTTP, or a proxy that holds the certificate). Over HTTPS a browser reaches no other name without a
 * certificate warning.
 */
export function ownHosts(opts: {
  readonly me: string
  readonly mountHosts: () => Iterable<string>
  readonly certStore: Pick<CertStore, 'lookup'>
  /** Whether a host is a local mail domain (the domain table's `kind` is `local`); absent: none are. */
  readonly localDomain?: (host: string) => Promise<boolean>
  readonly now?: () => number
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
  const now = opts.now ?? Date.now
  const local = opts.localDomain ? rememberedLocal(opts.localDomain, now) : undefined
  return async (host) => {
    if (host === me) return true
    for (const h of opts.mountHosts()) if (h === host) return true
    const creds = await opts.certStore.lookup(host)
    if (creds !== null && certificate(creds)?.checkHost(host) !== undefined) return true
    return local ? local(host) : false
  }
}
