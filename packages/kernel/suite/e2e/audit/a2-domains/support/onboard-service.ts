import { loadClientSettings, mtaStsPolicy } from '#autoconfig'
import { onboardService } from '#onboard'
import type { HarakaService, ServiceContext, ServiceFactory } from 'haraka'

// a global is the one thing the worker and the server's own module loader share
const shared = globalThis as unknown as { a2domainsHttps?: Set<string>; a2domainsDav?: boolean }

/** Domains whose HTTPS hosts (MTA-STS policy, `/.well-known/caldav|carddav`) answer as they should. */
export const healthyHttps = (): Set<string> => {
  shared.a2domainsHttps ??= new Set()
  return shared.a2domainsHttps
}

/** Whether `/.well-known/caldav|carddav` of the mail host redirect to the DAV address. */
export const davRedirects = (on: boolean): void => {
  shared.a2domainsDav = on
}

export const resetHttps = (): void => {
  healthyHttps().clear()
  davRedirects(false)
}

/**
 * The real onboard service with the doctor's two HTTPS fetches answered here instead of over the network: a domain in
 * `healthyHttps()` serves the policy this server publishes and redirects the DAV paths where RFC 6764 says; any other
 * domain is unreachable, as in the admin suite (whose names resolve nowhere).
 */
export const service: ServiceFactory = async (ctx: ServiceContext): Promise<HarakaService> => {
  const client = await loadClientSettings(ctx)
  const domainOf = (url: string) => new URL(url).hostname.replace(/^mta-sts\./, '')
  return onboardService({
    fetchPolicy: async (url) =>
      healthyHttps().has(domainOf(url)) ? { status: 200, body: mtaStsPolicy(client().mtaSts) } : null,
    fetchRedirect: async () => (shared.a2domainsDav ? { status: 301, location: client().dav?.url ?? null } : null),
  })(ctx)
}
