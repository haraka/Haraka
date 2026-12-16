import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { seal, unseal } from '#auth'
import type { DnsblState } from '../dnsbl-monitor.ts'
import type { DoctorReport } from '../doctor.ts'
import { credentialSummary, type ProviderCredentials, type ProviderId, PublishError } from './provider.ts'

interface StoredCredentials {
  readonly sealed: string
  readonly summary: Readonly<Record<string, string>>
  readonly updatedAt: string
}

/** Owner → provider → credentials. The owner is a domain's tenant (`tenant:<id>`), or `operator` for domains without one. */
type CredentialsFile = Record<string, Record<string, StoredCredentials>>
/** Domain → `ownedKey`s of the values this server published. */
type LedgerFile = Record<string, string[]>

const ownerOf = (tenant: string | null) => (tenant === null ? 'operator' : `tenant:${tenant}`)

/**
 * The DNS state of the install. DNS provider credentials, sealed with AES-256-GCM under the install's secret (auth.ini `[main] secret_key`), and the
 * ledger of what this server published per domain, the latest DNS reports, the blocklist state. Files are mode 0600 in a 0700 directory, written by rename; writes
 * are serialized.
 */
export class PublishStore {
  readonly #dir: string
  readonly #key: Uint8Array | null
  #writes: Promise<unknown> = Promise.resolve()

  constructor(dir: string, key: Uint8Array | null) {
    this.#dir = dir
    this.#key = key
  }

  async #read<T extends object>(file: string): Promise<T> {
    const text = await readFile(path.join(this.#dir, file), 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return '{}'
      throw err
    })
    return JSON.parse(text) as T
  }

  /** Writes are serialized: each writer reads what the one before it wrote. */
  #write(file: string, content: () => Promise<object>): Promise<void> {
    const run = this.#writes.then(async () => {
      const data = await content()
      await mkdir(this.#dir, { recursive: true, mode: 0o700 })
      const target = path.join(this.#dir, file)
      await writeFile(`${target}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 })
      await rename(`${target}.tmp`, target)
    })
    this.#writes = run.catch(() => {})
    return run
  }

  #update<T extends object>(file: string, change: (data: T) => void): Promise<void> {
    return this.#write(file, async () => {
      const data = await this.#read<T>(file)
      change(data)
      return data
    })
  }

  async credentials(tenant: string | null, provider: ProviderId): Promise<ProviderCredentials | null> {
    const stored = (await this.#read<CredentialsFile>('credentials.json'))[ownerOf(tenant)]?.[provider]
    if (!stored) return null
    try {
      return JSON.parse(unseal(this.#key, stored.sealed)) as ProviderCredentials
    } catch (err) {
      throw new PublishError(
        'secret-key-required',
        'The stored DNS credentials do not open with auth.ini [main] secret_key: enter them again',
        { cause: err },
      )
    }
  }

  async summary(tenant: string | null, provider: ProviderId): Promise<Readonly<Record<string, string>> | null> {
    return (await this.#read<CredentialsFile>('credentials.json'))[ownerOf(tenant)]?.[provider]?.summary ?? null
  }

  async saveCredentials(tenant: string | null, c: ProviderCredentials, now: number): Promise<Record<string, string>> {
    const key = this.#key
    if (key === null)
      throw new PublishError(
        'secret-key-required',
        'Storing DNS credentials needs auth.ini [main] secret_key, which encrypts them at rest',
      )
    const summary = { ...credentialSummary(c), updatedAt: new Date(now).toISOString() }
    const entry = { sealed: seal(key, JSON.stringify(c)), summary, updatedAt: summary.updatedAt }
    await this.#update<CredentialsFile>('credentials.json', (data) => {
      data[ownerOf(tenant)] = { ...data[ownerOf(tenant)], [c.provider]: entry }
    })
    return summary
  }

  async removeCredentials(tenant: string | null, provider: ProviderId): Promise<void> {
    await this.#update<CredentialsFile>('credentials.json', (data) => {
      delete data[ownerOf(tenant)]?.[provider]
    })
  }

  /** The latest DNS check of each domain (the monitor's). */
  async reports(): Promise<DoctorReport[]> {
    return (await this.#read<{ reports?: DoctorReport[] }>('reports.json')).reports ?? []
  }

  async saveReports(reports: readonly DoctorReport[]): Promise<void> {
    await this.#write('reports.json', async () => ({ reports }))
  }

  /** The blocklist checks of the sending addresses, their mutes, and what the operators were told. */
  async blocklists(): Promise<DnsblState | null> {
    return (await this.#read<{ state?: DnsblState }>('blocklists.json')).state ?? null
  }

  async saveBlocklists(state: DnsblState): Promise<void> {
    await this.#write('blocklists.json', async () => ({ state }))
  }

  async owned(domain: string): Promise<Set<string>> {
    return new Set((await this.#read<LedgerFile>('published.json'))[domain] ?? [])
  }

  async recordPublished(domain: string, written: readonly string[], released: readonly string[]): Promise<void> {
    await this.#update<LedgerFile>('published.json', (data) => {
      const keys = new Set(data[domain] ?? [])
      for (const k of released) keys.delete(k)
      for (const k of written) keys.add(k)
      data[domain] = [...keys].sort()
    })
  }
}
