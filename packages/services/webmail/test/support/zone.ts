/** Runs `fn` with the process in time zone `tz`, then restores the host's. Node re-reads TZ when it is assigned. */
export function inZone<T>(tz: string, fn: () => T): T {
  const saved = process.env.TZ
  process.env.TZ = tz
  try {
    return fn()
  } finally {
    if (saved === undefined) delete process.env.TZ
    else process.env.TZ = saved
  }
}
