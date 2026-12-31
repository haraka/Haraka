import type { Cancellable } from './signal.ts'

/**
 * A typed handle to a service (Backstage `createServiceRef`). `root` services are one instance per process;
 * `plugin` services are created per plugin binding (its logger, config, results).
 */
export interface ServiceRef<T> {
  /** The service id, such as `core.dns`. */
  readonly id: string
  readonly scope: 'root' | 'plugin'
  /** Phantom field carrying T; never set. */
  readonly type?: T
}

export const createServiceRef = <T>(id: string, scope: 'root' | 'plugin' = 'root'): ServiceRef<T> => ({ id, scope })

/**
 * Looks up the services the server and plugins provide, by `ServiceRef`.
 * @v3 server.notes
 */
export interface Services {
  /** Returns the service; throws an error with the code `SERVICE_MISSING` when nothing provides the ref. */
  get<T>(ref: ServiceRef<T>): T
  /** Returns the service, or undefined when nothing provides the ref. */
  find<T>(ref: ServiceRef<T>): T | undefined
}

/**
 * A typed extension point a plugin publishes so other plugins (modules) can add to it: admin routes, cert stores,
 * backup contributors, store drivers. T is the API the owner exposes to modules.
 */
export interface ExtensionPoint<T> {
  readonly id: string
  readonly type?: T
}

export const createExtensionPoint = <T>(id: string): ExtensionPoint<T> => ({ id })

export interface ExtensionPointBinding<T = unknown> {
  readonly point: ExtensionPoint<T>
  readonly api: T
}

export const provideExtensionPoint = <T>(point: ExtensionPoint<T>, api: T): ExtensionPointBinding<T> => ({ point, api })

/** The record types the resolver answers. */
export type DnsRecordType = 'A' | 'AAAA' | 'MX' | 'TXT' | 'PTR' | 'CNAME' | 'NS' | 'SRV' | 'TLSA' | 'SOA'

/** An MX record. */
export interface MxRecord {
  readonly exchange: string
  readonly priority: number
}

/** A TLSA record (RFC 6698). */
export interface TlsaRecord {
  readonly usage: number
  readonly selector: number
  readonly matchingType: number
  readonly data: Uint8Array
}

/** The record type each `DnsRecordType` returns. */
export interface DnsRecordMap {
  A: string
  AAAA: string
  MX: MxRecord
  TXT: string
  PTR: string
  CNAME: string
  NS: string
  SRV: { readonly name: string; readonly port: number; readonly priority: number; readonly weight: number }
  TLSA: TlsaRecord
  SOA: { readonly nsname: string; readonly hostmaster: string; readonly serial: number; readonly minttl: number }
}

/** The answer to one DNS query. */
export interface DnsAnswer<T> {
  /** The records, typed by record type. */
  readonly records: readonly T[]
  /** DNSSEC authenticated-data bit; DANE needs it (00 §7 v4.x). False when the resolver cannot tell. */
  readonly authenticated: boolean
  /** Seconds the answer may be cached; of an empty or NXDOMAIN answer, how long "no such record" may be (0: unknown). */
  readonly ttl: number
  /** NXDOMAIN, as distinct from an empty NOERROR answer. */
  readonly nxdomain: boolean
}

/**
 * Resolves DNS records. Errors carry a `DNS_*` code, temporary for SERVFAIL and timeouts; it is injected, never a
 * module singleton.
 */
export interface DnsResolver {
  /**
   * Resolves the records of one type; NXDOMAIN is an answer with `nxdomain` set, where node:dns threw `ENOTFOUND`.
   * @v3 dns.resolve
   */
  resolve<K extends DnsRecordType>(name: string, type: K, signal?: Cancellable): Promise<DnsAnswer<DnsRecordMap[K]>>
}

/** A write's TTL in seconds, or `KvWriteOptions`. */
export type KvWrite = number | KvWriteOptions

export interface KvWriteOptions {
  readonly ttl?: number
  /**
   * Security state (a ban, an account lock, a revocation, an OAuth grant): a store bounded by its entry count never
   * evicts it to make room. It leaves only by its TTL or a delete; past the store's bound a new key is refused with
   * `KV_FULL`. Redis and SQL stores do not evict, so they ignore it.
   */
  readonly keep?: boolean
}

export const kvTtl = (write: KvWrite | undefined): number | undefined =>
  typeof write === 'number' ? write : write?.ttl

export interface KeyValueStore {
  get(key: string, signal?: Cancellable): Promise<string | null>
  set(key: string, value: string, write?: KvWrite, signal?: Cancellable): Promise<void>
  /** Like Redis INCRBY: the TTL and `keep` apply only when the key is new. */
  incr(key: string, by?: number, write?: KvWrite, signal?: Cancellable): Promise<number>
  delete(key: string, signal?: Cancellable): Promise<boolean>
}

export interface PubSub {
  publish(channel: string, message: string): Promise<void>
  subscribe(channel: string, onMessage: (message: string) => void, signal?: Cancellable): Promise<void>
}

export type MetricLabels = Readonly<Record<string, string>>

export interface Counter {
  inc(labels?: MetricLabels, by?: number): void
}
export interface Gauge {
  set(value: number, labels?: MetricLabels): void
  inc(labels?: MetricLabels, by?: number): void
  dec(labels?: MetricLabels, by?: number): void
}
export interface Histogram {
  observe(value: number, labels?: MetricLabels): void
}

/** Prometheus-shaped; names are snake_case and prefixed `haraka_` by core, not by the caller. */
export interface Metrics {
  counter(name: string, help: string, labelNames?: readonly string[]): Counter
  gauge(name: string, help: string, labelNames?: readonly string[]): Gauge
  histogram(name: string, help: string, buckets?: readonly number[], labelNames?: readonly string[]): Histogram
}

export interface RateLimitResult {
  readonly allowed: boolean
  readonly remaining: number
  readonly resetMs: number
}

export interface RateLimiter {
  consume(key: string, cost?: number, signal?: Cancellable): Promise<RateLimitResult>
  /** Returns capacity taken by `consume`, e.g. a concurrency slot released on the paired terminal event. */
  refund(key: string, cost?: number, signal?: Cancellable): Promise<void>
}

export interface Clock {
  /** Wall-clock ms since the epoch. */
  now(): number
  /** Monotonic ms, for deadlines. */
  monotonic(): number
}

export interface TlsCredentials {
  readonly key: string | Uint8Array
  readonly cert: string | Uint8Array
  readonly names: readonly string[]
  readonly notAfter: number
}

/** Cert stores (files, ACME, a secret manager) register here; SNI lookups go through them. */
export interface CertStore {
  readonly name: string
  lookup(servername: string | null, signal?: Cancellable): Promise<TlsCredentials | null>
  /** Fires when a certificate changes, so listeners swap their SecureContext. */
  watch?(onChange: (names: readonly string[]) => void, signal?: Cancellable): void
  /** Every certificate the store can serve, for the expiry metrics; absent for a store that cannot list them. */
  list?(): Promise<readonly Pick<TlsCredentials, 'names' | 'notAfter'>[]>
}

/**
 * The domains this server receives mail for: the directory's when one is installed, else config/host_list and smtp.ini
 * `host_list`. `local`: mailboxes here; `relay`: accepted and forwarded; null: not ours.
 */
export interface DomainTable {
  kind(domain: string, signal?: Cancellable): Promise<'local' | 'relay' | null>
  /** The local domain set up first: the directory's earliest, else the first host_list name; null: none. */
  first(signal?: Cancellable): Promise<string | null>
}

export const dnsServiceRef = createServiceRef<DnsResolver>('core.dns')
export const domainTableRef = createServiceRef<DomainTable>('core.domains')
export const kvServiceRef = createServiceRef<KeyValueStore>('core.kv')
export const pubsubServiceRef = createServiceRef<PubSub>('core.pubsub')
export const metricsServiceRef = createServiceRef<Metrics>('core.metrics')
export const rateLimiterServiceRef = createServiceRef<RateLimiter>('core.rateLimiter')
export const clockServiceRef = createServiceRef<Clock>('core.clock')

export const certStoresExtensionPoint = createExtensionPoint<{ add(store: CertStore): void }>('core.certStores')
