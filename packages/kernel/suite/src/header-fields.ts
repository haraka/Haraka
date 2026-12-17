import { authservId } from 'haraka/mailauth/authserv'

/**
 * The message text (latin1, one char per byte) without the header fields `drop` matches, continuation lines included.
 * Fields end at LF, so a CRLF stays whole.
 */
export function withoutFields(text: string, drop: (field: string) => boolean): string {
  const blank = text.search(/\r?\n\r?\n/)
  const headEnd = blank < 0 ? text.length : text.indexOf('\n', blank) + 1
  const fields: string[] = []
  for (const line of text.slice(0, headEnd).split(/(?<=\n)/)) {
    if (/^[ \t]/.test(line) && fields.length) fields[fields.length - 1] += line
    else fields.push(line)
  }
  return fields.filter((f) => !drop(f)).join('') + text.slice(headEnd)
}

/** An Authentication-Results field (name and value) that claims the authserv-id `id`. */
export const authResultsOf =
  (id: string) =>
  (field: string): boolean =>
    /^authentication-results[ \t]*:/i.test(field) && authservId(field.slice(field.indexOf(':') + 1)) === id

/** Past this, a message without the end of its header is passed on unchanged. */
const MAX_HEADER = 1 << 20

/** `withoutFields` over a stream: only the header is held in memory. */
export function withoutFieldsOf(
  source: ReadableStream<Uint8Array>,
  drop: (field: string) => boolean,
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
          c.enqueue(head.length > MAX_HEADER ? head : Buffer.from(withoutFields(text, drop), 'latin1'))
          head = null
          if (done) c.close()
          return
        }
      }
    },
    cancel: (reason) => reader.cancel(reason),
  })
}
