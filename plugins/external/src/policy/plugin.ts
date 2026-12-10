import {
  type Address,
  type Decision,
  definePluginFor,
  type EnhancedStatus,
  type MessageBody,
  type PolicyDelegationSpec,
  type Recipient,
  type Transaction,
  type TransactionCtx,
} from '@haraka/core'
import { Address as EmailAddress } from '@haraka/email-address'
import type { SmtpHooks } from '@haraka/smtp'
import { EXTERNAL_INI, type ExternalConfig, externalConfigSchema } from '../config.ts'
import { ptrName } from '../milter/macros.ts'
import { parseSocket } from '../socket.ts'
import { type PolicyAttributes, PolicyClient } from './client.ts'

type H = SmtpHooks<MessageBody>
type TxnCtx = TransactionCtx<ExternalConfig, MessageBody>

/** What a policy answer asked for at the end of the message (Postfix access(5) actions that act on the message). */
interface Pending {
  prepend: [name: string, value: string][]
  hold: string | null
  discard: string | null
  redirect: string | null
  bcc: string[]
}

const pending = new WeakMap<Transaction, Pending>()
const pendingOf = (txn: Transaction): Pending => {
  let p = pending.get(txn)
  if (p === undefined) {
    p = { prepend: [], hold: null, discard: null, redirect: null, bcc: [] }
    pending.set(txn, p)
  }
  return p
}

/** One client per server and socket, kept across sessions and config reloads with the same socket. */
const clients = new Map<string, PolicyClient>()
function clientFor(spec: PolicyDelegationSpec): PolicyClient {
  const key = `${spec.socket} ${spec.timeout_ms}`
  let c = clients.get(key)
  if (c === undefined) {
    c = new PolicyClient(parseSocket(spec.socket), spec.timeout_ms)
    clients.set(key, c)
  }
  return c
}

/** The Postfix 3.x request attributes (SMTPD_POLICY_README); empty for what Haraka does not know. */
function attributes(ctx: TxnCtx, stage: PolicyDelegationSpec['stage'], rcpt: Recipient | null): PolicyAttributes {
  const s = ctx.session
  const txn = ctx.txn
  const tls = s.tls
  const size = txn.mailParams.SIZE
  return {
    request: 'smtpd_access_policy',
    protocol_state: stage.toUpperCase(),
    protocol_name: s.hello?.verb === 'HELO' ? 'SMTP' : 'ESMTP',
    helo_name: s.hello?.host ?? '',
    queue_id: txn.id,
    sender: txn.mailFrom?.address ?? '',
    recipient: rcpt?.address.address ?? (txn.rcpts.length === 1 ? (txn.rcpts[0] as Recipient).address.address : ''),
    recipient_count: stage === 'data' ? txn.rcpts.length : 0,
    client_address: s.remote.ip,
    client_name: ptrName(s.remote) ?? 'unknown',
    reverse_client_name: ptrName(s.remote) ?? 'unknown',
    instance: txn.id,
    sasl_method: s.auth?.mechanism ?? '',
    sasl_username: s.auth?.username ?? '',
    sasl_sender: '',
    size: typeof size === 'string' ? size : 0,
    ccert_subject: tls?.peer?.subject ?? '',
    ccert_issuer: '',
    ccert_fingerprint: tls?.peer?.fingerprint256 ?? '',
    ccert_pubkey_fingerprint: '',
    encryption_protocol: tls?.version ?? '',
    encryption_cipher: tls?.cipher ?? '',
    encryption_keysize: '',
    etrn_domain: '',
    stress: '',
    client_port: s.remote.port,
    policy_context: '',
    server_address: s.local.ip,
    server_port: s.local.port,
    compatibility_level: '',
    mail_version: '',
  }
}

const address = (raw: string): Address =>
  new EmailAddress(`<${raw.trim().replace(/^<(.*)>$/, '$1')}>`) as unknown as Address

/** `5.7.1 text` → the enhanced code (of the reply's class) and the rest. */
function split(text: string, cls: 4 | 5): { enhanced: EnhancedStatus; text: string | undefined } {
  const m = /^([245])\.(\d{1,3}\.\d{1,3})(?:\s+|$)/.exec(text)
  const rest = (m ? text.slice(m[0].length) : text).trim()
  return { enhanced: `${cls}.${m ? m[2] : '7.1'}` as EnhancedStatus, text: rest === '' ? undefined : rest }
}

/**
 * Postfix access(5) actions as a Decision now, or a change remembered for the end of the message. OK and DUNNO have
 * no opinion: a policy server cannot grant relaying. Throws on an unknown action (a server configuration problem).
 */
function act(ctx: TxnCtx, name: string, action: string): Decision | undefined {
  const m = /^(\S+)\s*(.*)$/s.exec(action.trim()) as RegExpExecArray
  const verb = (m[1] as string).toUpperCase()
  const arg = m[2] as string
  const p = pendingOf(ctx.txn)
  const reply = /^([45])\d\d$/.exec(verb)
  if (reply) {
    const code = Number(verb)
    const { enhanced, text = 'Access denied' } = split(arg, Number(reply[1]) as 4 | 5)
    if (code >= 500) return { action: 'reject', code, enhanced, text }
    return { action: 'tempfail', code, enhanced, text, ...(code === 421 ? { disconnect: true } : {}) }
  }
  switch (verb) {
    case 'OK':
    case 'DUNNO':
    case 'DEFER_IF_REJECT':
      return undefined
    case 'REJECT': {
      const { enhanced, text = 'Access denied' } = split(arg, 5)
      return { action: 'reject', code: 554, enhanced, text }
    }
    case 'DEFER':
    case 'DEFER_IF_PERMIT': {
      const { enhanced, text = 'Service unavailable' } = split(arg, 4)
      return { action: 'tempfail', code: 450, enhanced, text }
    }
    case 'HOLD':
      p.hold = arg || `policy ${name}`
      return undefined
    case 'DISCARD':
      p.discard = arg || `policy ${name}`
      return undefined
    case 'PREPEND': {
      const colon = arg.indexOf(':')
      if (colon <= 0) throw new Error(`PREPEND without a header: ${arg}`)
      p.prepend.push([arg.slice(0, colon).trim(), arg.slice(colon + 1).trim()])
      return undefined
    }
    case 'REDIRECT':
      p.redirect = address(arg).address
      return undefined
    case 'BCC':
      p.bcc.push(address(arg).address)
      return undefined
    case 'WARN':
    case 'INFO':
      ctx.log.info(`policy ${name}: ${verb} ${arg}`)
      return undefined
    default:
      throw new Error(`unsupported action ${verb}`)
  }
}

async function run(ctx: TxnCtx, stage: PolicyDelegationSpec['stage'], rcpt: Recipient | null) {
  for (const spec of ctx.config.policies) {
    if (spec.stage !== stage) continue
    let decision: Decision | undefined
    try {
      const reply = await clientFor(spec).query(attributes(ctx, stage, rcpt), ctx.signal)
      if (reply.action === undefined) throw new Error('policy reply without action=')
      decision = act(ctx, spec.name, reply.action)
      if (decision === undefined) continue
    } catch (err) {
      ctx.results.add({ err: `${spec.name} (${spec.socket}) failed at ${stage}: ${(err as Error).message}` })
      if (spec.on_error === 'continue') continue
      decision = { action: 'tempfail', code: 451, enhanced: '4.3.5', text: 'Server configuration problem' }
    }
    ctx.results.add({ fail: `${spec.name}:${stage}` })
    return decision
  }
  return undefined
}

/** The end-of-message changes policy answers asked for: headers, recipients, then hold or discard. */
function finish(ctx: TxnCtx): Decision | undefined {
  const p = pending.get(ctx.txn)
  if (p === undefined) return undefined
  for (const [name, value] of p.prepend) ctx.headers.prepend(name, value)
  if (p.redirect !== null) {
    for (let i = ctx.txn.rcpts.length - 1; i >= 0; i--) ctx.txn.envelope.removeRecipient(i)
    ctx.txn.envelope.addRecipient(address(p.redirect))
  }
  for (const bcc of p.bcc) ctx.txn.envelope.addRecipient(address(bcc))
  if (p.discard !== null) return { action: 'discard', reason: p.discard }
  if (p.hold !== null) return { action: 'quarantine', reason: p.hold }
  return undefined
}

/**
 * The Postfix policy delegation client: every `[policy.<name>]` of external.ini at its stage (MAIL, RCPT or DATA),
 * in file order; the first refusal wins. A failing server gets its `on_error` (tempfail: 451 4.3.5 "Server
 * configuration problem", as Postfix answers).
 */
export const policyPlugin = definePluginFor<H>()<ExternalConfig>({
  name: 'policy',
  config: { file: EXTERNAL_INI, schema: externalConfigSchema },
  setup(env) {
    env.onShutdown(closePolicyClients)
  },
  hooks: {
    mail: (ctx) => run(ctx, 'mail', null) as never,
    rcpt: (ctx, rcpt) => run(ctx, 'rcpt', rcpt) as never,
    data: (ctx) => run(ctx, 'data', null) as never,
    data_post: (ctx) => finish(ctx) as never,
  },
})

/** Closes the idle policy connections (tests, shutdown). */
export function closePolicyClients(): void {
  for (const c of clients.values()) c.close()
  clients.clear()
}
