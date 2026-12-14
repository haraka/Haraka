import { logger } from './logger.ts'

/** What `outbound.send_email` was asked to deliver; v4 hands these to its queue, the test kit keeps them. */
export const queued: { from: unknown; to: unknown; contents: unknown; options: unknown }[] = []

const log = logger.log_if_level('INFO', 'LOGINFO', 'outbound')

/** Where a running server sends v3 `outbound.send_email` calls (its queue); without one they are only recorded. */
export type OutboundSender = (message: {
  readonly from: unknown
  readonly to: unknown
  readonly contents: unknown
  readonly options: unknown
}) => Promise<string>

let sender: OutboundSender | null = null

/** The server installs its queue here at boot; null restores the recording-only shim (the test kit). */
export function useSender(next: OutboundSender | null): void {
  sender = next
}

export function send_email(
  from: unknown,
  to: unknown,
  contents: unknown,
  next?: (code: number, msg: string) => void,
  options?: unknown,
) {
  queued.push({ from, to, contents, options })
  if (sender === null) {
    log(`queued message from ${from}`)
    next?.(906, 'queued')
    return
  }
  sender({ from, to, contents, options }).then(
    (id) => next?.(906, `queued as ${id}`),
    (err: Error) => next?.(903, `queue failed: ${err.message}`),
  )
}

/** v3 kept the transaction's notes on the queued item (todo.js); outbound hooks read them as `hmail.todo.notes`. */
export function send_trans_email(
  transaction: { mail_from: unknown; rcpt_to: unknown; message_stream: unknown; notes?: unknown },
  next?: (code: number, msg: string) => void,
) {
  send_email(transaction.mail_from, transaction.rcpt_to, transaction.message_stream, next, {
    notes: transaction.notes,
  })
}

/** v3 `outbound.get_stats()` (process_title): `<queued>/<deliveries in flight>/<pending retries>`. */
export function get_stats(): string {
  return `${queued.length}/0/0`
}

/**
 * v3's outbound object (outbound/index.js), which plugins import or `haraka_require`: one mutable object, so a
 * method a test replaces on it is the one every plugin calls.
 */
const outbound = { send_email, send_trans_email, get_stats }
export default outbound
// what `require()` of it gives, as v3's outbound/index.js did
export { outbound as 'module.exports' }
