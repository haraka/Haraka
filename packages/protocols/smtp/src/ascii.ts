import { domainToASCII } from 'node:url'
import type { Reply } from './protocol.ts'

const NON_ASCII = /[^\p{ASCII}]/u
const NON_ASCII_RUN = /[^\p{ASCII}]/gu
/** A word of reply text: no space or address punctuation. */
const WORD = /[^\s<>()",;:]+/gu

/** RFC 6533 §3 `\x{HEXPOINT}`: the 7-bit spelling of a character outside ASCII. */
const escapeChar = (c: string): string => `\\x{${(c.codePointAt(0) as number).toString(16).toUpperCase()}}`
const escapeAll = (text: string): string => text.replace(NON_ASCII_RUN, escapeChar)

export const hasNonAscii = (text: string): boolean => NON_ASCII.test(text)

/**
 * `text` in ASCII for a reply line (RFC 6531 §3.7.4): a domain, alone or after `@`, becomes its A-label and every
 * other character outside ASCII its RFC 6533 `\x{HEX}` escape.
 */
export function asciiText(text: string): string {
  if (!NON_ASCII.test(text)) return text
  return text.replace(WORD, (word) => {
    if (!NON_ASCII.test(word)) return word
    const at = word.lastIndexOf('@')
    const domain = domainToASCII(word.slice(at + 1))
    if (domain !== '' && (at >= 0 || word.includes('.'))) return `${escapeAll(word.slice(0, at + 1))}${domain}`
    return escapeAll(word)
  })
}

export const asciiReply = (reply: Reply): Reply =>
  reply.lines.some(hasNonAscii) ? { ...reply, lines: reply.lines.map(asciiText) } : reply
