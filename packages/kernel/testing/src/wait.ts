import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'

const DEFAULT_TIMEOUT_MS = 15_000

export interface WaitOptions {
  /** The failure bound only: a passing wait returns as soon as its condition holds. */
  readonly timeoutMs?: number
  readonly intervalMs?: number
}

/**
 * Rejects with `what` when `promise` has not settled within the bound, so a test that awaits an event which never
 * comes fails with a message instead of hanging the file.
 */
export async function bounded<T>(promise: PromiseLike<T>, what: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)), timeoutMs)
  })
  try {
    return await Promise.race([promise, expired])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Polls `check` until it returns a value other than `undefined`, `null` or `false`, and returns that value. Use it
 * for state that has no event to await; prefer `bounded(promise)` or `waitForEvent` when there is one.
 */
export async function waitFor<T>(
  check: () => T | undefined | null | false | PromiseLike<T | undefined | null | false>,
  what: string,
  { timeoutMs = DEFAULT_TIMEOUT_MS, intervalMs = 5 }: WaitOptions = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== null && value !== false) return value
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
    await sleep(intervalMs)
  }
}

/** The arguments of the next `event` from `emitter`, or a rejection naming the event after the bound. */
export function waitForEvent(
  emitter: NodeJS.EventEmitter,
  event: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<unknown[]> {
  return bounded(once(emitter, event), `event '${event}'`, timeoutMs)
}
