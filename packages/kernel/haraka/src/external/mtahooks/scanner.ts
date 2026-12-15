import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import type {
  HookRequest,
  HookResponse,
  Logger,
  MtaHooksStage,
  Registration,
  RegistrationRequest,
  Subscription,
} from '#core'
import type { MtaHooksSpec } from '../config.ts'
import { matches } from './filter.ts'
import { spawnScanner } from './runner.ts'
import { project } from './state.ts'
import { httpTransport, ndjsonTransport, type Registered, type Transport, TransportError } from './transport.ts'

/** After a failed registration, the next attempt waits this long; invocations meanwhile fail (onFailure). */
const REGISTER_BACKOFF_MS = 10_000

// ../../package.json from src/mtahooks/ in the workspace and from dist/mtahooks/ in the published package
export const SOFTWARE_VERSION: string = (createRequire(import.meta.url)('../../../package.json') as { version: string })
  .version

/** A scanner failure (§7.3): the caller applies the subscription's onFailure. */
export class ScannerFailure extends Error {}

/**
 * A scanner confirms the subscriptions it was sent, possibly without some properties and grants (§4.2); anything
 * else is refused.
 */
export function checkConfirmed(requested: RegistrationRequest, confirmed: Registration): string | null {
  if (confirmed.serialization !== requested.serialization) return 'changed the serialization'
  if (confirmed.subscriptions.length !== requested.subscriptions.length) return 'changed the subscriptions'
  for (const [i, sub] of confirmed.subscriptions.entries()) {
    const asked = requested.subscriptions[i] as Subscription
    if (!isDeepStrictEqual(sub.stages, asked.stages) || !isDeepStrictEqual(sub.filter ?? null, asked.filter ?? null))
      return `changed subscription ${i}`
    if (!sub.properties.every((p) => asked.properties.includes(p))) return `widened the properties of subscription ${i}`
    if (!sub.grants.every((g) => asked.grants.some((a) => isDeepStrictEqual(a, g))))
      return `widened the grants of subscription ${i}`
  }
  return null
}

/** HTTP, a unix socket, or a scanner Haraka runs itself and reaches over its socket. */
function transportFor(spec: MtaHooksSpec, log: Logger): Transport {
  const t = spec.transport
  if (t.type === 'http') return httpTransport(t, { userAgent: `Haraka/${SOFTWARE_VERSION}` })
  if (t.type === 'unix') return ndjsonTransport(t.path)
  const child = spawnScanner(t, spec.label, log)
  const nd = ndjsonTransport(child.socket)
  return {
    async register(request, signal) {
      await child.ready(undefined, signal)
      return nd.register(request, signal)
    },
    deregister: (reg, signal) => nd.deregister(reg, signal),
    hook: (reg, ids, request, timeoutMs, signal) => nd.hook(reg, ids, request, timeoutMs, signal),
    close() {
      nd.close()
      return child.stop()
    },
  }
}

/** One `[mtahooks.<label>]`: its registration (registered on first use, renewed, deregistered on close) and calls. */
export class Scanner {
  readonly spec: MtaHooksSpec
  /** The MTA name registered when the spec names none (§4.1 `name`): the server's, known once a session runs. */
  me: string
  readonly #transport: Transport
  readonly #request: Omit<RegistrationRequest, 'name'>
  readonly #log: Logger
  #reg: Registered | null = null
  #registering: Promise<Registered> | null = null
  #retryAt = 0
  #pausedUntil = 0
  #renew: NodeJS.Timeout | undefined
  #closed = false

  constructor(spec: MtaHooksSpec, me: string, log: Logger, transport?: Transport) {
    this.spec = spec
    this.me = me
    this.#log = log
    this.#transport = transport ?? transportFor(spec, log)
    this.#request = {
      label: spec.label,
      softwareVersion: SOFTWARE_VERSION,
      timeoutMs: spec.timeoutMs,
      expiresAt: null,
      serialization: spec.serialization,
      subscriptions: spec.subscriptions,
    }
  }

  get label(): string {
    return this.spec.label
  }

  /** The confirmed registration, registering first when there is none. */
  registered(signal?: AbortSignal): Promise<Registered> {
    if (this.#reg !== null) return Promise.resolve(this.#reg)
    if (this.#closed) return Promise.reject(new ScannerFailure('closed'))
    if (Date.now() < this.#retryAt) return Promise.reject(new ScannerFailure('not registered (retrying later)'))
    this.#registering ??= this.#register(signal).finally(() => {
      this.#registering = null
    })
    return this.#registering
  }

  async #register(signal?: AbortSignal): Promise<Registered> {
    try {
      const request = { ...this.#request, name: this.spec.mtaName ?? this.me }
      const reg = await this.#transport.register(request, signal)
      const widened = checkConfirmed(request, reg.registration)
      if (widened !== null) {
        await this.#transport.deregister(reg).catch(() => undefined)
        throw new TransportError(`the scanner ${widened}`)
      }
      this.#reg = reg
      this.#log.info(`mtahooks ${this.label}: registered ${reg.registration.id}`)
      this.#scheduleRenewal(reg)
      return reg
    } catch (err) {
      this.#retryAt = Date.now() + REGISTER_BACKOFF_MS
      this.#log.error(`mtahooks ${this.label}: registration failed: ${(err as Error).message}`)
      throw new ScannerFailure(`registration failed: ${(err as Error).message}`)
    }
  }

  /** §4.4: register again before `expiresAt` (at 80% of the remaining time), then delete the old registration. */
  #scheduleRenewal(reg: Registered): void {
    clearTimeout(this.#renew)
    const expires = reg.registration.expiresAt === null ? Number.NaN : Date.parse(reg.registration.expiresAt)
    if (Number.isNaN(expires)) return
    this.#renew = setTimeout(
      async () => {
        if (this.#reg !== reg) return
        this.#reg = null
        const next = await this.registered().catch(() => null)
        if (next !== null) await this.#transport.deregister(reg).catch(() => undefined)
      },
      Math.max(1000, (expires - Date.now()) * 0.8),
    )
    this.#renew.unref()
  }

  /** The first confirmed subscription that lists the stage and whose filter matches (§4.1). */
  subscription(stage: MtaHooksStage, state: HookRequest): Subscription | undefined {
    const subs = this.#reg?.registration.subscriptions ?? this.spec.subscriptions
    return subs.find((s) => s.stages.includes(stage) && matches(s.filter, state))
  }

  /** One hook request; the patch, or a ScannerFailure. A 404 re-registers and sends once more (§4.4). */
  async invoke(
    state: HookRequest,
    sub: Subscription,
    ids: { readonly requestId: string; readonly context: string },
    signal?: AbortSignal,
  ): Promise<HookResponse> {
    if (Date.now() < this.#pausedUntil) throw new ScannerFailure('rate limited (429)')
    const started = Date.now()
    for (let attempt = 0; ; attempt++) {
      const reg = await this.registered(signal)
      const timeoutMs = this.spec.timeoutMs - (Date.now() - started)
      if (timeoutMs <= 0) throw new ScannerFailure('no time left')
      const request = project({ ...state, timeoutMs }, sub.properties)
      let out: Awaited<ReturnType<Transport['hook']>>
      try {
        out = await this.#transport.hook(reg, ids, request, timeoutMs, signal)
      } catch (err) {
        throw new ScannerFailure((err as Error).message)
      }
      if (out.status === 200) return (out as { patch: HookResponse }).patch
      if (out.status === 204) return []
      const failed = out as { status: number; problem: { code?: string } | null; retryAfterMs: number | null }
      if (failed.status === 404 && attempt === 0 && this.#reg === reg) {
        this.#reg = null
        continue
      }
      if (failed.status === 429) this.#pausedUntil = Date.now() + (failed.retryAfterMs ?? 1000)
      throw new ScannerFailure(`HTTP ${failed.status}${failed.problem?.code ? ` ${failed.problem.code}` : ''}`)
    }
  }

  async close(): Promise<void> {
    this.#closed = true
    clearTimeout(this.#renew)
    const reg = this.#reg
    this.#reg = null
    if (reg !== null) await this.#transport.deregister(reg).catch(() => undefined)
    await this.#transport.close()
  }
}
