import { HarakaError } from './errors.ts'

/** C0 controls, DEL and C1: RFC 4013 §2.3 prohibits them in SASLprep strings (C.2.1, and C1 in C.2.2). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

/**
 * A header field value: text and TAB, with CR/LF only as RFC 5322 §2.2.3 folding (a line break followed by WSP). A
 * bare CR or LF, NUL or another control would end the field or the header block early.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const HEADER_VALUE = /^(?:[^\u0000-\u0008\u000a-\u001f\u007f]|\r?\n[ \t])*$/

/** RFC 5322 §3.6.8 field-name: printable US-ASCII except colon. */
const HEADER_NAME = /^[!-9;-~]+$/

/** True when `value` holds CR, LF, NUL, TAB or another C0/C1 control or DEL. */
export const hasControl = (value: string): boolean => CONTROL.test(value)

/**
 * Untrusted text about to become a token of a line- or delimiter-based protocol (vpopmaild, policy delegation, SMTP
 * client commands). Throws `UNSAFE_VALUE` for a control character, so a CR/LF can never start a second command.
 */
export function assertLineSafe(value: string, what: string): string {
  if (hasControl(value)) throw new HarakaError('UNSAFE_VALUE', `${what} contains a control character`)
  return value
}

/** Throws `UNSAFE_VALUE` for a field name or value that would not stay one header field. */
export function assertHeaderField(name: string, value: string): void {
  if (!HEADER_NAME.test(name)) throw new HarakaError('UNSAFE_VALUE', `header name ${JSON.stringify(name)} is invalid`)
  if (!HEADER_VALUE.test(value)) throw new HarakaError('UNSAFE_VALUE', `header ${name} has a line break or control`)
}
