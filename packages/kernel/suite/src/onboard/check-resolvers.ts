import { execFile } from 'node:child_process'
import { isIP } from 'node:net'
import { type Cancellable, createServiceRef, type Logger } from 'haraka/core'
import { stubResolver } from 'haraka/outbound'
import type { CheckResolver } from './lookup.ts'

/** `host`, `host:port`, `[v6]` or `[v6]:port`. */
export function parseResolver(spec: string): { host: string; port: number } | null {
  const text = spec.trim()
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(text)
  const plain = /^([^:]+)(?::(\d+))?$/.exec(text)
  const [, host, port] = bracket ?? plain ?? []
  if (!host || isIP(host) === 0) return null
  return { host, port: port ? Number(port) : 53 }
}

const isLoopback = (host: string): boolean => host === '::1' || host.startsWith('127.')

/** Replaces the resolvers of `onboard.ini [dns] check_resolvers` and the system's (tests). */
export const checkResolversRef = createServiceRef<readonly CheckResolver[]>('onboard.checkResolvers')

/** Replaces the default `commandFlush` (tests). */
export const resolverFlushRef = createServiceRef<ResolverFlush>('onboard.resolverFlush')

/**
 * The resolvers the DNS check asks, each its own source, so one with a stale cache does not hide what the others see.
 * A loopback resolver is a cache on this machine.
 */
export function checkResolvers(specs: readonly string[], timeoutMs: number): CheckResolver[] {
  const out: CheckResolver[] = []
  for (const spec of specs) {
    const at = parseResolver(spec)
    if (at) out.push({ name: spec.trim(), dns: stubResolver({ ...at, timeoutMs }), local: isLoopback(at.host) })
  }
  return out
}

/** Clears names from this server's resolver cache; true when it ran. Never throws. */
export type ResolverFlush = (zones: readonly string[], signal?: Cancellable) => Promise<boolean>

/** The names to flush: `domain` covers everything below it (its empty non-terminals too), the rest are flushed alone. */
export function flushZones(domain: string, names: Iterable<string>): string[] {
  const below = (n: string) => n === domain || n.endsWith(`.${domain}`)
  const lower = [...new Set([...names].map((n) => n.toLowerCase().replace(/\.$/, '')))]
  const inside = lower.some(below)
  return [...(inside ? [domain] : []), ...lower.filter((n) => !below(n))]
}

/** `<command> flush_zone <name>` for each zone; a missing program is no failure, any other failure is logged. */
export function commandFlush(command: string, log: Pick<Logger, 'warn'>): ResolverFlush {
  const run = (zone: string, signal?: Cancellable) =>
    new Promise<boolean>((resolve) => {
      execFile(
        command,
        ['flush_zone', zone],
        { signal: signal as AbortSignal, timeout: 10_000 },
        (err, _out, stderr) => {
          if (!err) return resolve(true)
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
            log.warn(`dns: ${command} flush_zone ${zone} failed: ${stderr.trim() || err.message}`)
          resolve(false)
        },
      )
    })
  return async (zones, signal) => {
    if (!command) return false
    let ran = false
    for (const zone of zones) ran = (await run(zone, signal)) || ran
    return ran
  }
}
