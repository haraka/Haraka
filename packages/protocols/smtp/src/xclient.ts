import { isIPv4, isIPv6 } from 'node:net'
import { decodeXtext } from './dsn.ts'
import { isHostOrAddress } from './parser.ts'

/** Postfix XCLIENT attributes (XCLIENT_README): what a trusted proxy says about the real client. */
export interface XclientAttributes {
  readonly addr?: string
  readonly port?: number
  readonly name?: string
  readonly helo?: string
  readonly login?: string
  readonly proto?: 'SMTP' | 'ESMTP'
  readonly destaddr?: string
  readonly destport?: number
}

export type XclientParse = { readonly attributes: XclientAttributes } | { readonly error: string }

const UNAVAILABLE = /^\[(?:UNAVAILABLE|TEMPUNAVAIL)\]$/i
// biome-ignore lint/suspicious/noControlCharactersInRegex: forwarded values reach headers and logs (v3 GHSA fix)
const CONTROL = /[\x00-\x1f\x7f]/g

const address = (value: string): string | null => {
  const v6 = /^IPV6:(.+)$/i.exec(value)
  if (v6) return isIPv6(v6[1] as string) ? (v6[1] as string).toLowerCase() : null
  return isIPv4(value) ? value : null
}

const port = (value: string): number | null => {
  if (!/^\d{1,5}$/.test(value)) return null
  const n = Number(value)
  return n <= 65535 ? n : null
}

/**
 * Parses the arguments of `XCLIENT name=value ...`. Values are xtext; `[UNAVAILABLE]` and `[TEMPUNAVAIL]` mean
 * "unknown" and leave the attribute unset. NAME, HELO and LOGIN describe the client, so they are attacker-controlled
 * even from a trusted proxy: a NAME or HELO that is not a host name or address is dropped, LOGIN loses its control
 * characters.
 */
export function parseXclient(rest: string): XclientParse {
  const out: Record<string, string | number> = {}
  for (const token of rest.split(' ')) {
    if (token === '') continue
    const eq = token.indexOf('=')
    if (eq < 1) return { error: `bad attribute ${token}` }
    const key = token.slice(0, eq).toUpperCase()
    const raw = decodeXtext(token.slice(eq + 1))
    if (raw === null) return { error: `bad xtext in ${key}` }
    if (UNAVAILABLE.test(raw)) continue
    switch (key) {
      case 'ADDR':
      case 'DESTADDR': {
        const a = address(raw)
        if (a === null) return { error: `bad address in ${key}` }
        out[key.toLowerCase()] = a
        break
      }
      case 'PORT':
      case 'DESTPORT': {
        const p = port(raw)
        if (p === null) return { error: `bad port in ${key}` }
        out[key.toLowerCase()] = p
        break
      }
      case 'PROTO': {
        const proto = raw.toUpperCase()
        if (proto !== 'SMTP' && proto !== 'ESMTP') return { error: 'PROTO must be SMTP or ESMTP' }
        out.proto = proto
        break
      }
      case 'NAME':
      case 'HELO':
        if (isHostOrAddress(raw)) out[key.toLowerCase()] = raw
        break
      case 'LOGIN':
        out.login = raw.replace(CONTROL, '')
        break
      default:
        return { error: `unknown attribute ${key}` }
    }
  }
  return { attributes: out as XclientAttributes }
}
