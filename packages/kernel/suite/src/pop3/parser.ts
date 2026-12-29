import type { Pop3Command, Pop3ParseError } from './ast.ts'

export type ParseResult =
  | { readonly ok: true; readonly command: Pop3Command }
  | { readonly ok: false; readonly error: Pop3ParseError }

/** RFC 1939 msg-number: a positive decimal; 32 bits is far beyond any maildrop. */
const MSG = /^[1-9][0-9]{0,9}$/
const LINES = /^[0-9]{1,10}$/
/** RFC 4422 mechanism names: upper-case letters, digits, `-` and `_`, up to 20 characters. */
const MECHANISM = /^[A-Za-z0-9_-]{1,20}$/

const fail = (kind: Pop3ParseError['kind'], keyword: string, message: string): ParseResult => ({
  ok: false,
  error: { kind, keyword, message },
})

const ok = (command: Pop3Command): ParseResult => ({ ok: true, command })

const NO_ARGS = new Set(['CAPA', 'STLS', 'UTF8', 'STAT', 'NOOP', 'RSET', 'QUIT', 'LAST'] as const)
type NoArgName = typeof NO_ARGS extends Set<infer N> ? N : never

/**
 * One command line, without its CRLF. Keywords are case-insensitive (RFC 1939 §3). Arguments are split on runs of
 * spaces, more lenient than the single SP of the grammar; USER and PASS take the rest of the line, because RFC 1939
 * §7 lets a server treat spaces in the PASS argument as part of the password.
 */
export function parseCommand(line: string): ParseResult {
  const space = line.indexOf(' ')
  const keyword = (space < 0 ? line : line.slice(0, space)).toUpperCase()
  const rest = space < 0 ? '' : line.slice(space + 1)
  const args = rest.split(' ').filter(Boolean)
  const msgArg = (optional: boolean): number | null | undefined => {
    if (args.length === 0 && optional) return null
    if (args.length !== 1 || !MSG.test(args[0] as string)) return undefined
    return Number(args[0])
  }
  switch (keyword) {
    case 'USER':
    case 'PASS': {
      const value = rest.trim()
      if (!value) return fail('syntax', keyword, `${keyword} needs an argument`)
      return ok(keyword === 'USER' ? { name: 'USER', user: value } : { name: 'PASS', password: rest })
    }
    case 'APOP':
      return ok({ name: 'APOP' })
    case 'AUTH': {
      if (args.length === 0) return ok({ name: 'AUTH', mechanism: null, initial: null })
      const [mechanism = '', initial] = args
      if (args.length > 2 || !MECHANISM.test(mechanism))
        return fail('syntax', keyword, 'AUTH mechanism [initial-response]')
      return ok({
        name: 'AUTH',
        mechanism: mechanism.toUpperCase(),
        initial: initial === undefined ? null : initial === '=' ? '' : initial,
      })
    }
    case 'LIST':
    case 'UIDL': {
      const msg = msgArg(true)
      if (msg === undefined) return fail('syntax', keyword, `${keyword} [msg]`)
      return ok({ name: keyword, msg })
    }
    case 'RETR':
    case 'DELE': {
      const msg = msgArg(false)
      if (msg === undefined || msg === null) return fail('syntax', keyword, `${keyword} msg`)
      return ok({ name: keyword, msg })
    }
    case 'TOP': {
      const [msg = '', lines = ''] = args
      if (args.length !== 2 || !MSG.test(msg) || !LINES.test(lines)) return fail('syntax', keyword, 'TOP msg n')
      return ok({ name: 'TOP', msg: Number(msg), lines: Number(lines) })
    }
    default:
      if (NO_ARGS.has(keyword as NoArgName)) {
        if (args.length) return fail('syntax', keyword, `${keyword} takes no arguments`)
        return ok({ name: keyword as NoArgName })
      }
      return fail('unknown-command', keyword, 'unknown command')
  }
}
