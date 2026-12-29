import { isIP, isIPv6 } from 'node:net'
import type { SmtpCommand, SmtpPath } from './commands.ts'
import type { EnhancedStatus, EsmtpParams } from './protocol.ts'

/** A line the engine answers itself, without a session decision. */
export interface CommandError {
  readonly error: true
  readonly code: number
  readonly enhanced: EnhancedStatus
  readonly text: string
}

export type ParsedCommand = SmtpCommand | CommandError

const fail = (code: number, enhanced: EnhancedStatus, text: string): CommandError => ({
  error: true,
  code,
  enhanced,
  text,
})

const syntax = (text = 'Syntax error'): CommandError => fail(501, '5.5.4', text)

// biome-ignore lint/suspicious/noControlCharactersInRegex: RFC 5321 forbids control characters in these fields
const CONTROL = /[\x00-\x1f\x7f]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: RFC 1869 §6 esmtp-value excludes control characters
const PARAM = /^([A-Za-z0-9][A-Za-z0-9-]*)(?:=([^= \x00-\x1f\x7f]+))?$/
const NON_ASCII = /[^\x20-\x7e]/
const MECHANISM = /^[A-Za-z0-9_-]{1,20}$/
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const BDAT_ARGS = /^(\d{1,15})(?: +(LAST))? *$/i

const HOST_NAME = /^(?:[a-z0-9_-]{1,63}\.)*[a-z0-9_-]{1,63}\.?$/i
// RFC 3696 §2: a TLD is never all-numeric, so 1.2.3 is a malformed IP
const NUMERIC_TLD = /(?:^|\.)\d+\.?$/

/**
 * RFC 5321 §4.1.1.1 wants a Domain or an address literal. Underscores, dotless names, bare IPs and untagged IPv6
 * literals are common in the wild, so they pass too (as in v3). HELO, XCLIENT and rDNS names reach the Received field.
 */
export function isHostOrAddress(host: string): boolean {
  if (isIP(host)) return true
  const literal = /^\[(?:ipv6:(.+)|(.+))\]$/i.exec(host)
  if (literal) return literal[1] ? isIPv6(literal[1]) : isIP(literal[2] as string) !== 0
  if (host.replace(/\.$/, '').length > 253) return false
  return HOST_NAME.test(host) && !NUMERIC_TLD.test(host)
}

/**
 * Splits `<path> params` (after `FROM:`/`TO:` and optional spaces, as v3 accepts). The path is in angle brackets, or
 * bare up to the first space (v3 leniency, `MAIL FROM: user@host`). Quoted local parts may hold spaces and `>`.
 */
export function splitPath(text: string): { path: string; rest: string } | null {
  if (text[0] !== '<') {
    const space = text.indexOf(' ')
    const path = space < 0 ? text : text.slice(0, space)
    if (path.includes('<') || path.includes('>')) return null
    return { path, rest: space < 0 ? '' : text.slice(space) }
  }
  let quoted = false
  for (let i = 1; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '\\') i++
      else if (c === '"') quoted = false
    } else if (c === '"') quoted = true
    else if (c === '<') return null
    else if (c === '>') {
      const rest = text.slice(i + 1)
      if (rest !== '' && rest[0] !== ' ') return null
      return { path: text.slice(1, i), rest }
    }
  }
  return null
}

function hasUnquotedSpace(path: string): boolean {
  let quoted = false
  for (let i = 0; i < path.length; i++) {
    const c = path[i]
    if (quoted && c === '\\') i++
    else if (c === '"') quoted = !quoted
    else if (c === ' ' && !quoted) return true
  }
  return false
}

/** RFC 1869 §6 parameters; keys upper-cased, a bare keyword is `true`. */
export function parseParams(text: string): EsmtpParams | CommandError {
  const params: Record<string, string | true> = {}
  for (const token of text.split(' ')) {
    if (token === '') continue
    const m = PARAM.exec(token)
    if (!m) return syntax(`Syntax error in parameters (${token})`)
    const key = (m[1] as string).toUpperCase()
    if (Object.hasOwn(params, key)) return syntax(`Duplicate parameter ${key}`)
    params[key] = m[2] ?? true
  }
  return params
}

/** RFC 6531 §3.7.4.2: `VRFY String [SP SMTPUTF8]`. */
function withUtf8Parameter(verb: 'VRFY' | 'EXPN', rest: string): SmtpCommand {
  const m = /^(.*\S) +SMTPUTF8 *$/i.exec(rest)
  return m ? { verb, argument: m[1] as string, smtputf8: true } : { verb, argument: rest }
}

function parsePathCommand(rest: string, prefix: RegExp, verb: 'MAIL' | 'RCPT'): ParsedCommand {
  const m = prefix.exec(rest)
  if (!m) return syntax(verb === 'MAIL' ? 'Syntax: MAIL FROM:<address>' : 'Syntax: RCPT TO:<address>')
  const split = splitPath(rest.slice(m[0].length))
  if (!split) return syntax('Syntax error in address')
  const { path: raw } = split
  if (CONTROL.test(raw) || hasUnquotedSpace(raw)) return syntax('Syntax error in address')
  if (verb === 'RCPT' && raw === '') return fail(501, '5.1.3', 'Recipient address required')
  const params = parseParams(split.rest)
  if ('error' in params) return params as CommandError
  const path: SmtpPath = { raw, utf8: NON_ASCII.test(raw) }
  return verb === 'MAIL' ? { verb, from: path, params } : { verb, to: path, params }
}

/**
 * Parses one command line, CRLF removed, decoded as UTF-8. Never throws: a malformed line is a `CommandError` with
 * the reply v3 gives for it (501 syntax), and an unknown verb is `UNKNOWN` for `unrecognized_command`.
 */
export function parseCommand(line: string): ParsedCommand {
  const space = line.indexOf(' ')
  const name = space < 0 ? line : line.slice(0, space)
  const rest = space < 0 ? '' : line.slice(space + 1).replace(/^ +/, '')
  const verb = name.toUpperCase()
  switch (verb) {
    case 'HELO':
    case 'EHLO':
    case 'LHLO': {
      const host = rest.split(' ')[0] as string
      if (host === '') return syntax(`${verb} requires domain/address - see RFC 5321 4.1.1.1`)
      return isHostOrAddress(host) ? { verb, host } : { verb, host, invalid: true }
    }
    case 'MAIL':
      return parsePathCommand(rest, /^FROM: */i, 'MAIL')
    case 'RCPT':
      return parsePathCommand(rest, /^TO: */i, 'RCPT')
    case 'DATA':
    case 'RSET':
    case 'QUIT':
    case 'STARTTLS':
      return rest.trimEnd() === '' ? { verb } : syntax()
    case 'VRFY':
      // RFC 5321 §4.1.1.6: VRFY SP String
      return rest.trim() === '' ? syntax('Syntax: VRFY <string>') : withUtf8Parameter(verb, rest)
    case 'EXPN':
      return withUtf8Parameter(verb, rest)
    case 'NOOP':
    case 'HELP':
      return { verb, argument: rest }
    case 'AUTH': {
      const [mechanism = '', initial, extra] = rest.split(' ')
      if (!MECHANISM.test(mechanism) || extra !== undefined) return fail(501, '5.5.2', 'Syntax: AUTH mechanism')
      if (initial === undefined) return { verb, mechanism: mechanism.toUpperCase(), initialResponse: null }
      if (initial !== '=' && !BASE64.test(initial)) return fail(501, '5.5.2', 'Invalid base64 in initial response')
      return { verb, mechanism: mechanism.toUpperCase(), initialResponse: initial }
    }
    case 'BDAT': {
      const m = BDAT_ARGS.exec(rest)
      if (!m) return syntax('Syntax: BDAT size [LAST]')
      return { verb, size: Number(m[1]), last: m[2] !== undefined }
    }
    default:
      return { verb: 'UNKNOWN', name, rest }
  }
}

/** The command line as it may be logged: AUTH initial responses are redacted. */
export function redact(command: SmtpCommand, line: string): string {
  if (command.verb === 'AUTH' && command.initialResponse !== null) return `AUTH ${command.mechanism} ****`
  return line
}
