import type { AccountId, Cancellable, PrincipalId } from 'haraka/core'
import type { DirectoryBackend, WebAuthnStore } from 'haraka/sasl'
import { DirectoryError } from './errors.ts'
import { splitAddress } from './resolve.ts'

export interface DirectoryRouteSpec {
  readonly backend: DirectoryBackend
  /** Addresses and logins in these domains belong to this backend. */
  readonly domains: readonly string[]
}

/**
 * Several directories behind one (`directoryBackendsExtensionPoint`: "several register only when routing by
 * domain"): a domain's addresses and `user@domain` logins go to its backend, everything else to `fallback`, which also
 * answers the admin API. A principal belongs to the backend that returned it, so credential calls go back there.
 */
export function routedDirectory(routes: readonly DirectoryRouteSpec[], fallback: DirectoryBackend): DirectoryBackend {
  const byDomain = new Map<string, DirectoryBackend>()
  for (const r of routes) for (const d of r.domains) byDomain.set(d.toLowerCase(), r.backend)
  const all = [...new Set([...routes.map((r) => r.backend), fallback])]
  const owners = new Map<PrincipalId, DirectoryBackend>()
  const forDomain = (name: string) => byDomain.get(name) ?? fallback
  const forAddress = (address: string) => {
    const parts = splitAddress(address)
    return parts ? forDomain(parts.domain) : fallback
  }
  const remember = <T extends { id: PrincipalId } | null>(backend: DirectoryBackend, p: T): T => {
    if (p) owners.set(p.id, backend)
    return p
  }
  const owner = async (id: PrincipalId, signal?: Cancellable): Promise<DirectoryBackend | null> => {
    const known = owners.get(id)
    if (known) return known
    for (const b of all) if (remember(b, await b.principal(id, signal))) return b
    return null
  }
  const some = (f: (b: DirectoryBackend) => boolean) => all.some(f)
  return {
    name: `routed(${all.map((b) => b.name).join(',')})`,
    capabilities: {
      write: fallback.capabilities.write,
      scram: some((b) => b.capabilities.scram),
      appPasswords: some((b) => b.capabilities.appPasswords),
      groups: some((b) => b.capabilities.groups),
      subaddress: all.every((b) => b.capabilities.subaddress === true),
    },
    async principal(id, signal) {
      const b = await owner(id, signal)
      return b ? b.principal(id, signal) : null
    },
    async lookup(login, signal) {
      const b = login.includes('@') ? forAddress(login) : fallback
      return remember(b, await b.lookup(login, signal))
    },
    ...(some((b) => b.principalByAccount !== undefined)
      ? {
          async principalByAccount(account: AccountId, signal?: Cancellable) {
            for (const b of all) {
              const p = await b.principalByAccount?.(account, signal)
              if (p) return remember(b, p)
            }
            return null
          },
        }
      : {}),
    resolveAddress: (address, signal) => forAddress(address).resolveAddress(address, signal),
    separators: async (name, signal) => {
      const key = name.toLowerCase().replace(/\.$/, '')
      return (await forDomain(key).separators?.(key, signal)) ?? null
    },
    domain: (name, signal) => {
      const key = name.toLowerCase().replace(/\.$/, '')
      return forDomain(key).domain(key, signal)
    },
    // the admin API creates domains in the fallback
    firstDomain: async (signal) => (await fallback.firstDomain?.(signal)) ?? null,
    async verifyPassword(id, password, signal) {
      return (await owner(id, signal))?.verifyPassword(id, password, signal) ?? { ok: false }
    },
    async scramSecrets(id, mechanism, signal) {
      return (await (await owner(id, signal))?.scramSecrets?.(id, mechanism, signal)) ?? null
    },
    async cramMd5(id, signal) {
      return (await (await owner(id, signal))?.cramMd5?.(id, signal)) ?? null
    },
    async credentials(id, signal) {
      return (await (await owner(id, signal))?.credentials?.(id, signal)) ?? []
    },
    decoyPassword: async (login, password, signal) => {
      const b = login.includes('@') ? forAddress(login) : fallback
      await b.decoyPassword?.(login, password, signal)
    },
    ...(some((b) => b.verifyToken !== undefined)
      ? {
          async verifyToken(token: string, kind: 'oauthbearer' | 'xoauth2', signal?: Cancellable) {
            for (const b of all) {
              const id = await b.verifyToken?.(token, kind, signal)
              if (id) {
                owners.set(id, b)
                return id
              }
            }
            return null
          },
        }
      : {}),
    ...(some((b) => b.webauthn !== undefined) ? { webauthn: webauthn(all, owner, owners) } : {}),
    totp: {
      secret: async (id, signal) => (await (await owner(id, signal))?.totp?.secret(id, signal)) ?? null,
      consume: async (id, step, signal) => (await (await owner(id, signal))?.totp?.consume(id, step, signal)) ?? false,
    },
    ...(fallback.admin ? { admin: fallback.admin } : {}),
    // the fallback makes new addresses; the domains routed to it resolve them
    ...(fallback.masked ? { masked: fallback.masked } : {}),
  }
}

/** Passkeys in the backend of their principal; a sign-in finds the credential in whichever backend has it. */
function webauthn(
  all: readonly DirectoryBackend[],
  owner: (id: PrincipalId, signal?: Cancellable) => Promise<DirectoryBackend | null>,
  owners: Map<PrincipalId, DirectoryBackend>,
): WebAuthnStore {
  return {
    async find(credentialId, signal) {
      for (const b of all) {
        const found = await b.webauthn?.find(credentialId, signal)
        if (found) {
          owners.set(found.principal, b)
          return found
        }
      }
      return null
    },
    list: async (id, signal) => (await (await owner(id, signal))?.webauthn?.list(id, signal)) ?? [],
    async add(credential, signal) {
      const store = (await owner(credential.principal, signal))?.webauthn
      if (!store) throw new DirectoryError('DIRECTORY_READ_ONLY', `no passkeys for ${credential.principal}`)
      await store.add(credential, signal)
    },
    async used(credentialId, signCount, at, signal) {
      for (const b of all) if (await b.webauthn?.used(credentialId, signCount, at, signal)) return true
      return false
    },
  }
}
