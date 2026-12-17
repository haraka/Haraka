import type { HeaderView } from '#core'
import { decodeWords } from '@haraka/message-index'
import { appendRfc2231 } from './rfc2231.ts'

/**
 * A v3 header value (haraka-email-message `Header.parse`): the whitespace after the colon is gone (a fold may start
 * there), the folds stay as `\n` + WSP, and the trailing `\n` stays: plugins `.trim()` them.
 */
export const v3Value = (raw: string) => `${raw.replace(/^\s+/, '').replace(/\r\n/g, '\n')}\n`

/** v3 `decode_header`: the line breaks of a v3 value go, the WSP after each fold stays, RFC 2231 parameters are appended. */
export const v3Decoded = (value: string) => decodeWords(appendRfc2231(value.replace(/\r?\n/g, '')))

/**
 * Haraka 3's `transaction.header.headers_decoded`, also the legacy layer's: lowercase field name to decoded values in
 * order of appearance. Unlike `headers.decoded()`, trailing whitespace stays and decoded RFC 2231 parameters are
 * appended (` filename="été.txt";`). No prototype, as v3's: a field named `__proto__` is a key like any other.
 */
export function v3HeadersDecoded(headers: Pick<HeaderView, 'fields'>): Record<string, string[]> {
  const out: Record<string, string[]> = Object.create(null)
  for (const f of headers.fields()) {
    const name = f.name.toLowerCase()
    out[name] ??= []
    out[name].push(v3Decoded(v3Value(f.raw)))
  }
  return out
}
