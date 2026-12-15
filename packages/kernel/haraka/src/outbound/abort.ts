import type { Cancellable } from '#core'

/**
 * `p` for one caller of work several callers share: it rejects with the signal's reason once the caller gives up,
 * and the work goes on for the others.
 */
export function untilAborted<T>(p: Promise<T>, signal: Cancellable): Promise<T> {
  if (signal === undefined) return p
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}
