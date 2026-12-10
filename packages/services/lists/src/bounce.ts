import type { ListMessage } from './message.ts'

/** How far into a bounce the report is looked for. */
const REPORT_WINDOW = 64 * 1024

/**
 * True for an RFC 3464 delivery status notification that says a delivery failed permanently (`Action: failed` with a
 * 5.x.x `Status`). Delay notices, auto-replies and free-text bounces count as nothing: disabling a member on a guess
 * would let any vacation reply unsubscribe them.
 */
export function hardBounce(msg: ListMessage, bytes: Uint8Array): boolean {
  const type = msg.get('Content-Type') ?? ''
  if (!/^multipart\/report\b/i.test(type) || !/report-type\s*=\s*"?delivery-status/i.test(type)) return false
  const text = Buffer.from(bytes.subarray(0, REPORT_WINDOW)).toString('latin1')
  return /^Action:[ \t]*failed\b/im.test(text) && /^Status:[ \t]*5\.\d{1,3}\.\d{1,3}\b/im.test(text)
}
