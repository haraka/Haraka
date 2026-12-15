import { isDeepStrictEqual } from 'node:util'
import {
  type Grant,
  type HookRequest,
  type JsonPatchOperation,
  MTA_HOOKS_ACTION_RANK,
  type MtaHooksAction,
  type MtaHooksInboundStage,
  type Subscription,
} from '#core'
import { Address } from '@haraka/email-address'
import { parsePointer } from './patch.ts'

type Json = unknown
type Tokens = readonly string[]

/**
 * `*` in a grant path or a `values` entry matches any one reference token or any run of characters. Greedy
 * left-to-right search of the literal pieces: a regex of `.*` runs backtracks exponentially on a hostile value.
 */
export function wildcard(pattern: string, value: string): boolean {
  const pieces = pattern.split('*')
  const first = pieces[0] as string
  if (pieces.length === 1) return value === first
  const last = pieces.at(-1) as string
  const end = value.length - last.length
  if (end < first.length || !value.startsWith(first) || !value.endsWith(last)) return false
  let at = first.length
  for (const piece of pieces.slice(1, -1)) {
    const found = value.indexOf(piece, at)
    if (found < 0 || found + piece.length > end) return false
    at = found + piece.length
  }
  return true
}

const tokenMatch = (grant: string, token: string) => grant === '*' || grant === token

/** Whether a property or grant path covers a location: its tokens are a prefix of the location's. */
export function covers(path: string, location: Tokens): boolean {
  const g = parsePointer(path)
  return g.length <= location.length && g.every((t, i) => tokenMatch(t, location[i] as string))
}

/** §4.1.2: the most specific covering grant: most tokens, then literal tokens before `*`. */
export function grantFor(grants: readonly Grant[], location: Tokens): Grant | undefined {
  let best: { grant: Grant; tokens: string[] } | undefined
  for (const grant of grants) {
    if (!covers(grant.path, location)) continue
    const tokens = parsePointer(grant.path)
    if (best === undefined || more(tokens, best.tokens)) best = { grant, tokens }
  }
  return best?.grant
}

function more(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return a.length > b.length
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return b[i] === '*'
  return false
}

const pointer = (tokens: Tokens): string =>
  `/${tokens.map((t) => t.replace(/~/g, '~0').replace(/\//g, '~1')).join('/')}`

/** Every location whose value differs, at the deepest level where both sides are containers of the same kind. */
export function changedLocations(before: Json, after: Json, at: string[] = []): string[][] {
  if (isDeepStrictEqual(before, after)) return []
  const bothArrays = Array.isArray(before) && Array.isArray(after)
  const bothObjects =
    typeof before === 'object' &&
    typeof after === 'object' &&
    before !== null &&
    after !== null &&
    !Array.isArray(before) &&
    !Array.isArray(after) &&
    !(before instanceof Uint8Array) &&
    !(after instanceof Uint8Array)
  if (!bothArrays && !bothObjects) return [at]
  const b = before as Record<string, Json>
  const a = after as Record<string, Json>
  const keys = bothArrays
    ? Array.from({ length: Math.max((before as Json[]).length, (after as Json[]).length) }, (_, i) => String(i))
    : [...new Set([...Object.keys(b), ...Object.keys(a)])]
  return keys.flatMap((k) => changedLocations(b[k], a[k], [...at, k]))
}

const get = (doc: Json, tokens: Tokens): Json => {
  let node = doc
  for (const t of tokens) {
    if (typeof node !== 'object' || node === null) return undefined
    node = (node as Record<string, Json>)[t]
  }
  return node
}

/** String leaves at or below a location. */
const strings = (v: Json): string[] =>
  typeof v === 'string'
    ? [v]
    : typeof v === 'object' && v !== null && !(v instanceof Uint8Array)
      ? Object.values(v).flatMap(strings)
      : []

const size = (v: Json): number => (v instanceof Uint8Array ? v.length : Buffer.byteLength(JSON.stringify(v) ?? ''))

const IMMUTABLE = new Set(['stage', 'timestamp', 'timeoutMs'])
/** §5.2: sent at every inbound stage whatever the properties. */
const ALWAYS_SENT = new Set(['stage', 'action', 'decidedBy', 'response', 'timestamp', 'timeoutMs'])

/** §6.4: the actions each inbound stage permits. */
const STAGE_ACTIONS: Readonly<Record<MtaHooksInboundStage, readonly MtaHooksAction[]>> = {
  connect: ['accept', 'reject', 'disconnect'],
  ehlo: ['accept', 'reject', 'disconnect'],
  mail: ['accept', 'quarantine', 'reject', 'discard', 'disconnect'],
  rcpt: ['accept', 'quarantine', 'reject', 'discard', 'disconnect'],
  data: ['accept', 'quarantine', 'reject', 'discard', 'disconnect'],
}

/**
 * Locations Haraka can act on. A granted change elsewhere (session facts, the convenience properties of the message,
 * the body) is refused: the MTA cannot honour it.
 */
const APPLICABLE = [
  '/action',
  '/response',
  '/envelope/from/address',
  '/envelope/from/parameters',
  '/envelope/to',
  '/message/headers',
  '/rawMessage',
  '/ext',
]

const HEADER_NAME = /^[!-9;-~]+$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

/** A replacement message: base64 of a header block, a blank line, and a body (§9.5). */
function rawProblem(raw: unknown): string | null {
  if (typeof raw !== 'string' || !BASE64.test(raw)) return 'is not base64'
  const text = Buffer.from(raw, 'base64').toString('latin1')
  const end = text.indexOf('\r\n\r\n')
  if (end < 0) return 'has no header block'
  for (const line of text.slice(0, end).split(/\r\n(?![ \t])/)) {
    const colon = line.indexOf(':')
    if (colon <= 0 || !HEADER_NAME.test(line.slice(0, colon))) return 'has a malformed header field'
  }
  return null
}
const HEADER_VALUE = /^(?:[^\r\n]|\r\n[ \t])*$/
/** `s` is exactly one RFC 5321 mailbox (`user@domain`, no angle brackets). */
const isMailbox = (s: string): boolean => {
  try {
    return s !== '' && new Address(s).address === s
  } catch {
    return false
  }
}

/** §6.2 rule 2: a `test` path or a `copy`/`move` source the subscription did not send. */
export function unsentRead(ops: readonly JsonPatchOperation[], sub: Subscription): string | null {
  for (const op of ops) {
    const read = op.op === 'test' ? op.path : op.op === 'copy' || op.op === 'move' ? op.from : null
    if (
      read !== null &&
      !ALWAYS_SENT.has(parsePointer(read)[0] as string) &&
      !sub.properties.some((p) => covers(p, parsePointer(read)))
    )
      return `${op.op} reads ${read}, which was not sent`
  }
  return null
}

/** §6.2 rules 3–6 on the state a patch produced. Returns why it is invalid, or null. */
export function invalidPatch(before: HookRequest, after: HookRequest, sub: Subscription, label: string): string | null {
  const stage = before.stage as MtaHooksInboundStage
  for (const loc of changedLocations(before, after)) {
    const where = pointer(loc)
    if (
      IMMUTABLE.has(loc[0] as string) ||
      loc.includes('decidedBy') ||
      (loc[0] === 'traceId' && before.traceId != null)
    )
      return `${where} cannot change`
    if (!APPLICABLE.some((p) => covers(p, loc))) return `${where} cannot be changed by a scanner`
    const grant = grantFor(sub.grants, loc)
    if (grant === undefined) return `${where} is not granted`
    const value = get(after, loc)
    if (grant.values != null) {
      for (const s of strings(value))
        if (!grant.values.some((v) => wildcard(v, s))) return `${where}: '${s}' is not an allowed value`
    }
    if (grant.max != null) {
      const at = get(after, loc.slice(0, parsePointer(grant.path).length))
      if (typeof at === 'number' ? at > grant.max : size(at) > grant.max) return `${grant.path} exceeds ${grant.max}`
    }
    if (loc[0] === 'ext' && loc[1] === 'com.harakamail' && !(loc[2] === 'findings' && loc[3] === label))
      return `${where}: a scanner writes only ext/com.harakamail/findings/${label}`
  }
  return invalidState(before, after, stage, sub)
}

function invalidState(
  before: HookRequest,
  after: HookRequest,
  stage: MtaHooksInboundStage,
  sub: Subscription,
): string | null {
  const action = after.action as MtaHooksAction
  if (!STAGE_ACTIONS[stage].includes(action)) return `action '${String(action)}' is not permitted at ${stage}`
  const lowered = MTA_HOOKS_ACTION_RANK[action] < MTA_HOOKS_ACTION_RANK[before.action as MtaHooksAction]
  if (lowered && grantFor(sub.grants, ['action'])?.relax !== true)
    return `action ${before.action} → ${action} needs relax`
  const r = after.response as { code?: unknown; message?: unknown; enhancedCode?: unknown; delayMs?: unknown }
  if (
    typeof r !== 'object' ||
    r === null ||
    !Number.isInteger(r.code) ||
    typeof r.message !== 'string' ||
    /[\r\n]/.test(r.message) ||
    (r.enhancedCode != null && !/^[245]\.\d{1,3}\.\d{1,3}$/.test(String(r.enhancedCode))) ||
    (r.delayMs != null && !Number.isInteger(r.delayMs))
  )
    return 'response is malformed'
  const was = before.envelope?.to ?? []
  const now = after.envelope?.to ?? []
  if (now.length < was.length) return 'recipients cannot be removed'
  for (const [i, rcpt] of now.entries()) {
    const old = was[i]
    if (typeof rcpt?.address !== 'string' || !isMailbox(rcpt.address)) return `recipient ${i} is not an address`
    if (old === undefined) {
      if (stage !== 'data' || rcpt.status !== 'accepted') return `recipient ${i} cannot be added at ${stage}`
    } else if (
      old.status !== rcpt.status &&
      !(stage === 'data' && old.status === 'accepted' && rcpt.status === 'discarded')
    )
      return `recipient ${i}: ${old.status} → ${rcpt.status} is not permitted at ${stage}`
    else if (old.address !== rcpt.address && stage !== 'data') return `recipient ${i} cannot be rewritten at ${stage}`
  }
  const from = after.envelope?.from.address
  if (from !== undefined && from !== null && !isMailbox(from)) return 'envelope/from is not an address'
  if (!isDeepStrictEqual(before.rawMessage, after.rawMessage)) {
    if (!isDeepStrictEqual(before.message, after.message)) return 'a patch may change message or rawMessage, not both'
    const why = rawProblem(after.rawMessage)
    if (why !== null) return `rawMessage ${why}`
  }
  const sent = new Set((before.message?.headers ?? []).map((s) => JSON.stringify([s.name, s.value])))
  for (const h of after.message?.headers ?? []) {
    const strings = typeof h?.name === 'string' && typeof h.value === 'string'
    if (strings && sent.has(JSON.stringify([h.name, h.value]))) continue
    if (!strings || !HEADER_NAME.test(h.name) || !HEADER_VALUE.test(h.value))
      return `header field '${String(h?.name)}' is malformed`
  }
  return null
}
