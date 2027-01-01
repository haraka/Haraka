import { addressKey } from 'haraka/idna/display'
import { authservId } from 'haraka/mailauth/authserv'
import { resinfos } from '../dav/scheduling/auth-results.ts'
import { trustedAuthResults } from './cal/invite.ts'
import type { Email } from './jmap/types.ts'
import { fromAligned } from './remote-images.ts'

/** Every Received field of a message, topmost first (RFC 8621 §4.1.3). */
export const RECEIVED = 'header:Received:all'

/** What one method reported: `unknown` is no result, an error, or a result this server did not write. */
export type Check = 'pass' | 'fail' | 'none' | 'unknown'

export interface MethodResult {
  readonly result: Check
  /** The domain the method checked: `smtp.mailfrom` or `smtp.helo`, `header.d`, `header.from`. */
  readonly domain: string | null
}

export type Level = 'verified' | 'partial' | 'failed' | 'unknown'

/** Whether the last hop this server saw used TLS; `unknown` when no field of this server says. */
export type Transport = 'tls' | 'plain' | 'unknown'

export interface Security {
  readonly level: Level
  readonly spf: MethodResult
  readonly dkim: MethodResult
  readonly dmarc: MethodResult
  readonly tls: Transport
}

const NO_RESULT: MethodResult = { result: 'unknown', domain: null }

const CHECKS: Readonly<Record<string, Check>> = {
  pass: 'pass',
  fail: 'fail',
  hardfail: 'fail',
  softfail: 'fail',
  none: 'none',
  neutral: 'none',
}

const domainOf = (value: string | undefined): string | null => {
  const text = value?.slice(value.lastIndexOf('@') + 1)
  return text ? addressKey(text) : null
}

const RANK: Readonly<Record<Check, number>> = { unknown: 0, none: 1, fail: 2, pass: 3 }

function methodResult(field: string, method: string, domainProps: readonly string[]): MethodResult {
  let best: MethodResult = NO_RESULT
  for (const r of resinfos(field.replace(/\r?\n[ \t]+/g, ' '))) {
    if (r.method !== method) continue
    const result = CHECKS[r.result] ?? 'unknown'
    const prop = domainProps.find((p) => r.props.has(p))
    const found: MethodResult = { result, domain: prop === undefined ? null : domainOf(r.props.get(prop)) }
    // one passing signature is enough; a failing one shows over none
    if (RANK[result] > RANK[best.result]) best = found
  }
  return best
}

function levelOf(field: string, from: string, dmarc: MethodResult, rest: readonly MethodResult[]): Level {
  if (dmarc.result === 'fail') return 'failed'
  if (dmarc.result === 'pass' || (from.includes('@') && fromAligned(field, domainOf(from) as string))) return 'verified'
  return [dmarc, ...rest].some((m) => m.result === 'pass' || m.result === 'fail') ? 'partial' : 'unknown'
}

const WITH = /^(?:ESMTP|SMTP|LMTP|UTF8SMTP)(S)?A?$/i

/** The clauses of a Received field (RFC 5321 §4.4) as keyword and value, comments and the date dropped. */
function clauses(field: string): Map<string, string> {
  let text = ''
  for (let i = 0, depth = 0; i < field.length; i++) {
    const c = field[i] as string
    if (depth > 0) {
      if (c === '\\') i++
      else if (c === '(') depth++
      else if (c === ')') depth--
    } else if (c === '(') depth = 1
    else if (c === ';') break
    else text += c
  }
  const tokens = text.split(/\s+/).filter(Boolean)
  const out = new Map<string, string>()
  for (let i = 0; i < tokens.length; i++) {
    const key = (tokens[i] as string).toLowerCase()
    if (!['from', 'by', 'via', 'with', 'id', 'for'].includes(key)) continue
    if (!out.has(key)) out.set(key, tokens[i + 1] ?? '')
    i++
  }
  return out
}

/**
 * Whether the top Received field, written by one of `trusted` (it names that host in `by`), shows TLS. Senders write
 * the fields below it, so only the top one is read: it describes the last hop that host saw.
 */
function transportOf(received: readonly string[] | null | undefined, trusted: readonly string[]): Transport {
  const top = received?.[0]
  if (top === undefined) return 'unknown'
  const { by, with: proto } = Object.fromEntries(clauses(top))
  if (by === undefined || !trusted.includes(authservId(by))) return 'unknown'
  const match = proto === undefined ? null : WITH.exec(proto)
  if (match === null) return 'unknown'
  return match[1] === undefined ? 'plain' : 'tls'
}

/**
 * What this server recorded about a message's sender and connection. Only the top Authentication-Results field, and
 * only when one of `trusted` wrote it, is read (RFC 8601 §5); any other says nothing.
 */
export function securityOf(email: Email, trusted: readonly string[]): Security {
  const tls = transportOf(email[RECEIVED], trusted)
  const field = trustedAuthResults(email, trusted)
  if (field === null) return { level: 'unknown', spf: NO_RESULT, dkim: NO_RESULT, dmarc: NO_RESULT, tls }
  const spf = methodResult(field, 'spf', ['smtp.mailfrom', 'smtp.helo'])
  const dkim = methodResult(field, 'dkim', ['header.d'])
  const dmarc = methodResult(field, 'dmarc', ['header.from'])
  return { level: levelOf(field, email.from?.[0]?.email ?? '', dmarc, [spf, dkim]), spf, dkim, dmarc, tls }
}
