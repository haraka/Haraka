import { authservId, ORIGINAL_AR } from 'haraka/mailauth/authserv'

/**
 * The message text (latin1, one char per byte) with each header field, continuation lines included, replaced by what
 * `map` returns for it. Fields end at LF, so a CRLF stays whole.
 */
export function mapFields(text: string, map: (field: string) => string): string {
  const blank = text.search(/\r?\n\r?\n/)
  const headEnd = blank < 0 ? text.length : text.indexOf('\n', blank) + 1
  const fields: string[] = []
  for (const line of text.slice(0, headEnd).split(/(?<=\n)/)) {
    if (/^[ \t]/.test(line) && fields.length) fields[fields.length - 1] += line
    else fields.push(line)
  }
  return fields.map(map).join('') + text.slice(headEnd)
}

/** The message text without the header fields `drop` matches. */
export const withoutFields = (text: string, drop: (field: string) => boolean): string =>
  mapFields(text, (f) => (drop(f) ? '' : f))

/**
 * RFC 8601 §5: an Authentication-Results field claiming the authserv-id `id`, which only this server writes, renamed in
 * place to Original-Authentication-Results. It stays as evidence of the forgery; readers trust only
 * Authentication-Results.
 */
export const forgedAuthResults =
  (id: string) =>
  (field: string): string =>
    /^authentication-results[ \t]*:/i.test(field) && authservId(field.slice(field.indexOf(':') + 1)) === id
      ? `${ORIGINAL_AR}${field.slice(field.indexOf(':'))}`
      : field

/** Past this, a message without the end of its header is passed on unchanged. */
const MAX_HEADER = 1 << 20

/** `mapFields` over a stream: only the header is held in memory. */
export function mapFieldsOf(
  source: ReadableStream<Uint8Array>,
  map: (field: string) => string,
): ReadableStream<Uint8Array> {
  const reader = source.getReader()
  let head: Buffer | null = Buffer.alloc(0)
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      for (;;) {
        const { value, done } = await reader.read()
        if (head === null) {
          if (done) c.close()
          else c.enqueue(value)
          return
        }
        if (value !== undefined) head = Buffer.concat([head, value])
        const text = head.toString('latin1')
        if (done || head.length > MAX_HEADER || /\r?\n\r?\n/.test(text)) {
          c.enqueue(head.length > MAX_HEADER ? head : Buffer.from(mapFields(text, map), 'latin1'))
          head = null
          if (done) c.close()
          return
        }
      }
    },
    cancel: (reason) => reader.cancel(reason),
  })
}
