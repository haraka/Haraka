import type { Cancellable, CertStore, TlsCredentials } from '@haraka/core'

/**
 * The certificate source every TLS listener uses: stores registered through `certStoresExtensionPoint` (plugins) or
 * `HarakaService.certStores` (services, e.g. ACME), in registration order, then tls.ini's certificate. `watch`
 * subscribes to every registered store, so a renewed certificate replaces the cached SecureContext.
 */
/** A certificate every TLS listener may serve: which store serves it, its names, when it expires. */
export interface CertificateExpiry extends Pick<TlsCredentials, 'names' | 'notAfter'> {
  readonly store: string
}

export function layeredCertStore(
  stores: readonly CertStore[],
  fallback: TlsCredentials | null,
): Omit<CertStore, 'list'> & { list(): Promise<readonly CertificateExpiry[]> } {
  return {
    name: 'server',
    async lookup(servername: string | null, signal?: Cancellable): Promise<TlsCredentials | null> {
      if (servername !== null) {
        for (const store of stores) {
          const creds = await store.lookup(servername, signal)
          if (creds) return creds
        }
      }
      return fallback
    },
    watch(onChange, signal) {
      for (const store of stores) store.watch?.(onChange, signal)
    },
    /** Every certificate with the store that serves it (`tls.ini` for the fallback), for the expiry metrics. */
    async list() {
      const lists = await Promise.all(
        stores.map(async (store) =>
          (await (store.list?.() ?? [])).map((c) => ({ store: store.name, names: [...c.names], notAfter: c.notAfter })),
        ),
      )
      return [
        ...lists.flat(),
        ...(fallback ? [{ store: 'tls.ini', names: fallback.names, notAfter: fallback.notAfter }] : []),
      ]
    },
  }
}
