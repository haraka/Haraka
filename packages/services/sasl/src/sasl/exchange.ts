import type { Cancellable } from '@haraka/core'
import type { AuthFailureReason, AuthResult, SaslExchange, SaslStep } from '../sasl.ts'

export const EMPTY = new Uint8Array(0)
export const utf8 = (s: string) => new TextEncoder().encode(s)

const decoder = new TextDecoder('utf-8', { fatal: true })
/** Null for bytes that are not valid UTF-8 (every SASL mechanism here is UTF-8, RFC 4422 §3.4). */
export function text(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes)
  } catch {
    return null
  }
}

export const failure = (reason: AuthFailureReason, data?: Uint8Array): SaslStep =>
  data ? { type: 'failure', reason, data } : { type: 'failure', reason }

export const fromResult = (result: AuthResult, data?: Uint8Array): SaslStep =>
  result.ok
    ? data
      ? { type: 'success', identity: result.identity, data }
      : { type: 'success', identity: result.identity }
    : failure(result.reason, data)

/**
 * A mechanism's conversation as an async generator: it yields challenges, receives the client's responses and returns
 * the final step. The generator gets the initial response (null when the client sent none) and a getter for the
 * signal of the step in progress.
 */
export type Conversation = (
  initial: Uint8Array | null,
  signal: () => Cancellable,
) => AsyncGenerator<Uint8Array, SaslStep, Uint8Array>

export function conversation(run: Conversation): SaslExchange {
  let gen: AsyncGenerator<Uint8Array, SaslStep, Uint8Array> | undefined
  let finished = false
  let signal: Cancellable
  const current = () => signal
  return {
    async step(response, stepSignal) {
      if (finished) return failure('malformed')
      signal = stepSignal
      if (signal?.aborted) {
        finished = true
        return failure('aborted')
      }
      let next: IteratorResult<Uint8Array, SaslStep>
      if (gen) next = await gen.next(response ?? EMPTY)
      else {
        gen = run(response, current)
        next = await gen.next()
      }
      if (next.done) {
        finished = true
        return next.value
      }
      return { type: 'challenge', data: next.value }
    },
    abort() {
      finished = true
      void gen?.return(failure('aborted'))
    },
  }
}
