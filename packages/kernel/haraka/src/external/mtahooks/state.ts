import {
  HARAKA_EXT,
  type HookRequest,
  type MessageBody,
  type MtaHooksAction,
  type MtaHooksInboundStage,
  type MtaHooksRecipient,
  type MtaHooksRecipientStatus,
  type MtaHooksSession,
  type Recipient,
  type SenderAuth,
  type SessionCtx,
  type SmtpResponse,
  type Transaction,
} from '#core'
import { ptrName } from '../milter/macros.ts'
import { parsePointer } from './patch.ts'

type Json = unknown

const iso = (ms: number) => new Date(ms).toISOString()

const DEFAULT_RESPONSE: Readonly<Record<MtaHooksInboundStage, Omit<SmtpResponse, 'delayMs'>>> = {
  connect: { code: 220, enhancedCode: null, message: 'ESMTP ready' },
  ehlo: { code: 250, enhancedCode: null, message: 'Hello' },
  mail: { code: 250, enhancedCode: '2.1.0', message: 'OK' },
  rcpt: { code: 250, enhancedCode: '2.1.5', message: 'OK' },
  data: { code: 250, enhancedCode: '2.0.0', message: 'Message Queued' },
}

const STATUS: Readonly<Record<Recipient['status'], MtaHooksRecipientStatus>> = {
  pending: 'pending',
  accepted: 'accepted',
  rejected: 'failed',
  tempfailed: 'deferred',
}

/** ESMTP parameters as §5.4 wants them: upper-case keys, null for a keyword without a value. */
const parameters = (p: Readonly<Record<string, string | true>>): Record<string, string | null> =>
  Object.fromEntries(Object.entries(p).map(([k, v]) => [k.toUpperCase(), v === true ? null : v]))

function session(ctx: SessionCtx<unknown>): MtaHooksSession {
  const s = ctx.session
  const tls = s.tls
  const chain = tls?.peerChain ?? []
  return {
    id: s.id,
    startedAt: iso(s.startedAt),
    client: {
      ip: s.remote.ip,
      port: s.remote.port,
      ptr: ptrName(s.remote),
      ehlo: s.hello?.host ?? null,
      asn: null,
      country: null,
      activeConnections: null,
      proxy:
        s.proxy === null
          ? null
          : {
              protocol: s.proxy.version === 1 ? 'proxy-v1' : 'proxy-v2',
              ip: s.proxy.proxyIp,
              port: s.proxy.proxyPort,
              overridden: ['/session/client/ip', '/session/client/port'],
            },
    },
    server: { name: s.local.host, ip: s.local.ip, port: s.local.port },
    tls:
      tls === null
        ? null
        : {
            version: tls.version === 'TLSv1.2' || tls.version === 'TLSv1.3' ? tls.version : null,
            cipher: tls.cipher,
            peerCertificate:
              chain.length === 0
                ? null
                : {
                    chain: chain.map((c) => Buffer.from(c).toString('base64')),
                    verification: tls.verified ? 'pass' : tls.verifyError ? 'validation-failure' : 'none',
                  },
          },
    auth: s.auth === null ? null : { login: s.auth.username, method: s.auth.mechanism },
    counters: { transactions: s.transactionCount, errors: s.errors },
  }
}

function recipient(r: Recipient): MtaHooksRecipient {
  return {
    address: r.address.address,
    parameters: parameters(r.params),
    status: STATUS[r.status],
    response: null,
    decidedBy: 'mta',
    expansion: null,
  }
}

/** Sender authentication results the checks found so far (results keyed by check, `haraka/mailauth`). */
function senderAuth(txn: Transaction): SenderAuth {
  const of = (check: string, key: string) => {
    const v = txn.results.get(check)?.[key]
    return typeof v === 'string' ? v : null
  }
  return {
    iprev: null,
    spfHelo: null,
    spfMailFrom: of('spf', 'mfrom'),
    dkim: of('dkim', 'result'),
    dkim2: null,
    dmarc: of('dmarc', 'result'),
  }
}

const EMAIL_NULLS = [
  'inReplyTo',
  'references',
  'sender',
  'from',
  'to',
  'cc',
  'bcc',
  'replyTo',
  'sentAt',
  'bodyStructure',
  'bodyValues',
  'textBody',
  'htmlBody',
  'attachments',
  'hasAttachment',
  'preview',
] as const

export interface StateInput {
  readonly stage: MtaHooksInboundStage
  readonly timeoutMs: number
  /** What earlier stages of the transaction carried forward (§6.4): a quarantine or a discard. */
  readonly action: MtaHooksAction
  readonly ext: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  /** Build `/rawMessage` (the whole message, base64): only when a subscription reads it. */
  readonly raw: boolean
}

/**
 * The full inbound state of §6.1: every property the stage has, null where it has no value. The request a scanner
 * gets is `project()` of it.
 */
export async function buildState(ctx: SessionCtx<unknown>, input: StateInput): Promise<HookRequest> {
  const txn = (ctx as { txn?: Transaction<MessageBody> }).txn ?? null
  const body = input.stage === 'data' ? (txn?.body ?? null) : null
  const state: Record<string, Json> = {
    stage: input.stage,
    action: input.action,
    decidedBy: 'mta',
    response: { ...DEFAULT_RESPONSE[input.stage], delayMs: null },
    timestamp: new Date().toISOString(),
    timeoutMs: input.timeoutMs,
    traceId: ctx.session.traceId,
    session: session(ctx),
    ext: {
      ...structuredClone(input.ext),
      [HARAKA_EXT]: {
        ...(txn === null ? {} : { txnId: txn.id }),
        relaying: txn?.relaying ?? ctx.session.relaying,
        findings: { ...((input.ext[HARAKA_EXT]?.findings as object | undefined) ?? {}) },
        decisions: (txn?.decisions ?? ctx.session.decisions).map((d) => structuredClone(d.decidedBy)),
      },
    },
  }
  if (txn !== null && txn.mailFrom !== null) {
    state.envelope = {
      from: { address: txn.mailFrom.isNull() ? null : txn.mailFrom.address, parameters: parameters(txn.mailParams) },
      to: txn.rcpts.map(recipient),
    }
  }
  if (body !== null && txn !== null) {
    const headers = txn.headers
    state.message = {
      size: body.size,
      headers: headers.fields().map((f) => ({ name: f.name, value: f.raw })),
      subject: headers.decoded('subject')[0] ?? null,
      messageId: headers.has('message-id') ? [(headers.first('message-id') as string).replace(/^<|>$/g, '')] : null,
      ...Object.fromEntries(EMAIL_NULLS.map((k) => [k, null])),
    }
    state.rawMessage = input.raw ? Buffer.from(await body.bytes(undefined, ctx.signal)).toString('base64') : null
    state.senderAuth = senderAuth(txn)
  }
  return state as unknown as HookRequest
}

/** Always sent at inbound stages (§5.2). */
const ALWAYS = ['stage', 'action', 'decidedBy', 'response', 'timestamp', 'timeoutMs'] as const

/** The subtree of `src` the pointer selects (`*` selects every member), with its ancestors. */
function pick(src: Json, tokens: readonly string[]): Json {
  // a string is immutable: copying a base64 rawMessage would cost its full size per scanner
  if (tokens.length === 0) return typeof src === 'object' && src !== null ? structuredClone(src) : src
  if (typeof src !== 'object' || src === null) return undefined
  const [t, ...rest] = tokens as [string, ...string[]]
  if (Array.isArray(src)) {
    const out = src.map((v, i) => (t === '*' || t === String(i) ? pick(v, rest) : undefined))
    return out.some((v) => v !== undefined) ? out.map((v) => v ?? null) : undefined
  }
  const out: Record<string, Json> = {}
  for (const [k, v] of Object.entries(src)) {
    if (t !== '*' && t !== k) continue
    const p = pick(v, rest)
    if (p !== undefined) out[k] = p
  }
  return Object.keys(out).length ? out : undefined
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function merge(a: Json, b: Json): Json {
  if (a === undefined) return b
  if (Array.isArray(a) && Array.isArray(b)) return a.map((v, i) => (v === null ? b[i] : merge(v, b[i])))
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const out: Record<string, Json> = { ...(a as object) }
    for (const [k, v] of Object.entries(b)) {
      if (UNSAFE_KEYS.has(k)) continue
      out[k] = merge(out[k], v)
    }
    return out
  }
  return a
}

/** The request a subscription receives: the always-sent properties and what its properties cover (§5.2, §4.1). */
export function project(state: HookRequest, properties: readonly string[]): HookRequest {
  let out: Json = Object.fromEntries(
    ALWAYS.map((k) => [k, structuredClone((state as unknown as Record<string, Json>)[k])]),
  )
  for (const p of properties) out = merge(out, pick(state, parsePointer(p)) ?? {})
  return out as HookRequest
}
