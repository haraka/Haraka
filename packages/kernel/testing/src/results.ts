import type { Logger, ResultStore } from '@haraka/core'
import HarakaResults, { type Plugin } from '@haraka/results'

const nameOf = (p: Plugin) => (typeof p === 'string' ? p : p.name)

/** The store production sessions and transactions hold (haraka-results), logging through `log`. */
export function createResultStore(log: Logger): ResultStore {
  return new HarakaResults({
    loginfo: (p, msg) => log.info(`${nameOf(p)}: ${msg}`),
    logerror: (p, msg) => log.error(`${nameOf(p)}: ${String(msg)}`),
    logdebug: (p, msg) => log.debug(`${nameOf(p)}: ${msg}`),
  })
}
