import { HarakaError } from './errors.ts'

export { assertLineSafe, hasControl, UnsafeValueError } from '@haraka/smtp/protocol'

/**
 * A header field value: text and TAB, with CR/LF only as RFC 5322 §2.2.3 folding (a line break followed by WSP). A
 * bare CR or LF, NUL or another control would end the field or the header block early.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const HEADER_VALUE = /^(?:[^\u0000-\u0008\u000a-\u001f\u007f]|\r?\n[ \t])*$/

/** RFC 5322 §3.6.8 field-name: printable US-ASCII except colon. */
const HEADER_NAME = /^[!-9;-~]+$/

/** Throws `UNSAFE_VALUE` for a field name or value that would not stay one header field. */
export function assertHeaderField(name: string, value: string): void {
  if (!HEADER_NAME.test(name)) throw new HarakaError('UNSAFE_VALUE', `header name ${JSON.stringify(name)} is invalid`)
  if (!HEADER_VALUE.test(value)) throw new HarakaError('UNSAFE_VALUE', `header ${name} has a line break or control`)
}
