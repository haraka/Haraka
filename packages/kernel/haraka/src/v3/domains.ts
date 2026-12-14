import { hostList, listed } from '../domains.ts'
import { projectConfig, projectRoot } from './connection.ts'
import { logger } from './logger.ts'

/** The server's config/host_list lookup; none until a server is created. */
let isListed: ((domain: string) => boolean) | null = null

export function useHostList(lookup: ((domain: string) => boolean) | null): void {
  isListed = lookup
}

const logError = logger.log_if_level('ERROR', 'LOGERROR', 'domains')

/** Without a server (a v3 plugin suite on the test kit), v3's own table: the install's host_list and host_list_regex. */
function configured(domain: string): boolean {
  const config = projectConfig().module_config(projectRoot())
  const read = (file: string) => config.get(file, 'list', { no_watch: true })
  const table = hostList(read('host_list'), read('host_list_regex'), (p, err) =>
    logError(`config/host_list: skipping ${p}: ${err.message}`),
  )
  return listed(table, domain)
}

/**
 * v3's domains.mjs (haraka/Haraka#3716), `haraka_require('domains.mjs')`: `local` for a domain in config/host_list or
 * smtp.ini `host_list`, else null. v3's `kind` answers at once, so it reads no directory service.
 */
export const kind = (domain: unknown): 'local' | null =>
  typeof domain === 'string' && domain !== '' && (isListed ?? configured)(domain) ? 'local' : null
