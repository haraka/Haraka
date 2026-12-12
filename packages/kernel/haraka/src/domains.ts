import type { ConfigLoader } from '@haraka/config/schema'
import type { Logger, StandardSchemaV1 } from '#core'

/** config/host_list compiled: its names, and its `^…$` entries with host_list_regex's as one regex. */
export interface HostList {
  readonly names: ReadonlySet<string>
  readonly pattern: RegExp | null
}

const REGEX_ENTRY = /^\^(.+)\$$/

/**
 * As v3's domains.mjs (haraka/Haraka#3716, #3719): an entry that starts with `^` and ends with `$` is a
 * case-insensitive regex, anchored as a whole; any other is a name. Each `regexes` entry (the deprecated
 * host_list_regex) is a regex. An invalid regex is skipped, so it cannot take the other domains down with it.
 */
export function hostList(
  entries: readonly string[],
  regexes: readonly string[],
  skip: (pattern: string, err: Error) => void,
): HostList {
  const names = new Set<string>()
  const patterns: string[] = []
  for (const entry of entries) {
    const regex = REGEX_ENTRY.exec(entry)?.[1]
    if (regex === undefined) names.add(entry.toLowerCase())
    else patterns.push(regex)
  }
  const valid = [...patterns, ...regexes].filter((p) => {
    try {
      new RegExp(p)
      return true
    } catch (err) {
      skip(p, err as Error)
      return false
    }
  })
  return { names, pattern: valid.length > 0 ? new RegExp(`^(?:${valid.join('|')})$`, 'i') : null }
}

export const listed = (list: HostList, domain: string): boolean => {
  const name = domain.toLowerCase().replace(/\.$/, '')
  return list.names.has(name) || (list.pattern?.test(name) ?? false)
}

const listSchema: StandardSchemaV1<unknown, readonly string[]> = {
  '~standard': {
    version: 1,
    vendor: 'haraka',
    validate: (input) => ({ value: Array.isArray(input) ? input.map(String) : [] }),
  },
}

/**
 * config/host_list and host_list_regex with smtp.ini `host_list`, rebuilt when either file reloads. `first`: the first
 * name, smtp.ini's before config/host_list's.
 */
export async function hostListLookup(
  loader: ConfigLoader,
  iniHosts: readonly string[],
  log: Logger,
): Promise<{ listed: (domain: string) => boolean; first: () => string | null }> {
  const hosts = await loader.load('host_list', listSchema, { format: 'list' })
  const regexes = await loader.load('host_list_regex', listSchema, { format: 'list' })
  const build = () =>
    hostList([...iniHosts, ...hosts.current().value], regexes.current().value, (p, err) =>
      log.error(`config/host_list: skipping ${p}: ${err.message}`),
    )
  let table = build()
  hosts.subscribe(() => {
    table = build()
  })
  regexes.subscribe(() => {
    table = build()
  })
  return { listed: (domain) => listed(table, domain), first: () => table.names.values().next().value ?? null }
}
