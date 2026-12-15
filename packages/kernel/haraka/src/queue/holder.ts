import os from 'node:os'

/** The prefix of this host's lease holders. */
export const LEASE_HOST_PREFIX = `${os.hostname()}/`

/**
 * Who holds a SQL store's lease: `host/pid@process start`. A lease whose holder is gone is taken back at open, before
 * it expires. Only a holder on this host can be checked: the pids of another host or container mean nothing here.
 */
export const LEASE_HOLDER = `${LEASE_HOST_PREFIX}${process.pid}@${Math.round(performance.timeOrigin)}`

/** True when `holder` is a process of this host that has ended; any other holder's leases end at their expiry. */
export function holderGone(holder: string): boolean {
  if (!holder.startsWith(LEASE_HOST_PREFIX)) return false
  const [pidText, origin] = holder.slice(LEASE_HOST_PREFIX.length).split('@')
  const pid = Number(pidText)
  // the same pid with another start time is an earlier run of this process (a container restarts as pid 1)
  if (pid === process.pid) return holder !== LEASE_HOLDER && origin !== undefined
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'EPERM'
  }
}
