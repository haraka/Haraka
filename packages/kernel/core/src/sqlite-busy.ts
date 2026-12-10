const BUSY = 5
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/**
 * Runs SQLite setup that may meet SQLITE_BUSY at once, retrying with a short backoff. SQLite does not call the busy
 * handler everywhere: a process that opens a file while another runs WAL recovery after a crash, or switches the
 * journal mode, gets SQLITE_BUSY however long `busy_timeout` is. Processes opening one new file together (store
 * processes, the workers of `smtp.ini nodes > 0`) meet it.
 */
export function retryBusy(fn: () => void, deadlineMs = 10_000): void {
  const end = Date.now() + deadlineMs
  for (let wait = 5; ; wait = Math.min(wait * 2, 200)) {
    try {
      fn()
      return
    } catch (err) {
      if ((err as { errcode?: number }).errcode !== BUSY || Date.now() > end) throw err
      sleepSync(wait)
    }
  }
}
