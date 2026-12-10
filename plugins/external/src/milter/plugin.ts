import {
  type Decision,
  definePluginFor,
  type EnhancedStatus,
  type EsmtpParams,
  type MessageBody,
  type MilterSpec,
  type MilterStage,
  type Recipient,
  type Session,
  type Transaction,
  type TransactionCtx,
  type SessionCtx,
} from '@haraka/core'
import type { SmtpHooks } from '@haraka/smtp'
import { EXTERNAL_INI, type ExternalConfig, externalConfigSchema } from '../config.ts'
import { parseSocket } from '../socket.ts'
import { MilterConnection } from './client.ts'
import { applyModifications } from './modify.ts'
import { macroValues, ptrName } from './macros.ts'
import {
  BODY_CHUNK,
  Command,
  type CommandCode,
  cstrings,
  DEFAULT_MACROS,
  encodeConnect,
  encodeMacros,
  type MacroStageName,
  type Packet,
  Protocol,
  ProtocolError,
  parseReplyCode,
  Response,
  splitCstrings,
} from './protocol.ts'

type H = SmtpHooks<MessageBody>
type Ctx = SessionCtx<ExternalConfig>
type TxnCtx = TransactionCtx<ExternalConfig, MessageBody>

/** One milter's state in one SMTP session. */
interface MilterState {
  readonly spec: MilterSpec
  conn: MilterConnection | null
  /** The milter failed in this session; `on_error` decides every later stage. */
  failed: boolean
  /** Accepted (or discarded) at connect/helo: no more events this session. */
  sessionDone: boolean
  sessionDiscard: boolean
  /** MAIL was sent and the message has not ended (end of message, a refusal or an accept). */
  inMessage: boolean
  messageDone: boolean
  discard: boolean
}

const sessions = new WeakMap<Session, MilterState[]>()

function statesOf(ctx: Ctx): MilterState[] {
  const session = ctx.session
  let states = sessions.get(session)
  if (states === undefined) {
    states = ctx.config.milters.map((spec) => ({
      spec,
      conn: null,
      failed: false,
      sessionDone: false,
      sessionDiscard: false,
      inMessage: false,
      messageDone: false,
      discard: false,
    }))
    sessions.set(session, states)
  }
  return states
}

const MESSAGE_STAGES: ReadonlySet<MilterStage> = new Set(['mail', 'rcpt', 'data'])

const failure = (stage: MilterStage): Decision =>
  stage === 'connect'
    ? {
        action: 'tempfail',
        code: 421,
        enhanced: '4.7.1',
        text: 'Service unavailable - try again later',
        disconnect: true,
      }
    : { action: 'tempfail', code: 451, enhanced: '4.7.1', text: 'Service unavailable - try again later' }

/** One milter reply as a Decision, Postfix's texts for the bare replies. Undefined: continue. */
function verdict(st: MilterState, stage: MilterStage, reply: Packet): Decision | undefined {
  const message = MESSAGE_STAGES.has(stage)
  switch (reply.code) {
    case Response.continue:
      return undefined
    case Response.accept:
      if (message) {
        st.messageDone = true
        st.inMessage = false
      } else st.sessionDone = true
      return undefined
    case Response.discard:
      if (message) {
        st.discard = true
        st.messageDone = true
      } else st.sessionDiscard = true
      return undefined
    case Response.reject:
      return { action: 'reject', code: stage === 'connect' ? 554 : 550, enhanced: '5.7.1', text: 'Command rejected' }
    case Response.tempfail:
      return { action: 'tempfail', code: 451, enhanced: '4.7.1', text: 'Service unavailable - try again later' }
    case Response.connectionFail:
      return { action: 'disconnect' }
    case Response.replyCode: {
      const r = parseReplyCode(splitCstrings(reply.data)[0] ?? '')
      const enhanced = r.enhanced?.startsWith(String(r.code)[0] as string)
        ? (r.enhanced as EnhancedStatus)
        : ((r.code >= 500 ? '5.7.1' : '4.7.1') as EnhancedStatus)
      const text = r.lines.length === 1 ? (r.lines[0] as string) : r.lines
      if (r.code >= 500) return { action: 'reject', code: r.code, enhanced, text }
      return { action: 'tempfail', code: r.code, enhanced, text, ...(r.code === 421 ? { disconnect: true } : {}) }
    }
    default:
      throw new ProtocolError(`unexpected reply '${reply.code}' at ${stage}`)
  }
}

const params = (p: EsmtpParams): string[] => Object.entries(p).map(([k, v]) => (v === true ? k : `${k}=${v}`))

/** Runs one stage across the configured milters in order; the first refusal wins. */
async function runStage(
  ctx: Ctx,
  stage: MilterStage,
  send: (st: MilterState, conn: MilterConnection) => Promise<Decision | undefined>,
): Promise<Decision | undefined> {
  for (const st of statesOf(ctx)) {
    if (!st.spec.stages.includes(stage) || st.sessionDone) continue
    if (MESSAGE_STAGES.has(stage) && st.messageDone) continue
    if (st.failed) {
      if (st.spec.on_error === 'tempfail') return failure(stage)
      continue
    }
    try {
      st.conn ??= await MilterConnection.open(parseSocket(st.spec.socket), st.spec.timeout_ms, ctx.signal)
      const decision = await send(st, st.conn)
      if (decision === undefined) continue
      if (stage === 'mail' || stage === 'data') st.inMessage = false
      ctx.results.add({ fail: `${st.spec.name}:${stage}` })
      ctx.log.info(`milter ${st.spec.name} ${stage}: ${JSON.stringify(decision)}`)
      return decision
    } catch (err) {
      st.failed = true
      st.conn?.quit()
      st.conn = null
      ctx.results.add({
        err: `${st.spec.name} (${st.spec.socket}) failed at ${stage}: ${(err as Error).message}`,
      })
      if (st.spec.on_error === 'tempfail') return failure(stage)
    }
  }
  return undefined
}

/**
 * One protocol step: the stage's macros, then the command, unless the milter negotiated the step away (`skip`).
 * A step the milter will not answer (`noReply`) is sent without waiting.
 */
async function step(
  ctx: Ctx,
  st: MilterState,
  conn: MilterConnection,
  stage: MilterStage,
  code: CommandCode,
  data: Uint8Array | undefined,
  macros: MacroStageName | null,
  skip: number,
  noReply: number,
  extra?: { rcpt?: Recipient },
): Promise<Decision | undefined> {
  const n = conn.negotiated
  if (n.protocol & skip) return undefined
  if (macros !== null) {
    const values = macroValues(ctx, n.macros[macros] ?? DEFAULT_MACROS[macros], extra)
    if (values.size) conn.post(Command.macro, encodeMacros(code, values))
  }
  if (n.protocol & noReply) {
    conn.post(code, data)
    return undefined
  }
  return verdict(st, stage, await conn.command(code, data, ctx.signal))
}

const headerValue = (raw: string, leadingSpace: boolean): string => {
  const v = raw.replace(/\r\n/g, '\n')
  return leadingSpace ? v : v.replace(/^[ \t]+/, '')
}

/** Body chunks of at most 65535 bytes, until the end, a SMFIR_SKIP, or a reply that ends the message. */
async function sendBody(
  ctx: TxnCtx,
  st: MilterState,
  conn: MilterConnection,
  body: MessageBody,
): Promise<Decision | undefined> {
  const noReply = (conn.negotiated.protocol & Protocol.noReplyBody) !== 0
  const send = async (chunk: Uint8Array): Promise<Decision | 'skip' | undefined> => {
    if (noReply) return void conn.post(Command.body, chunk)
    const reply = await conn.command(Command.body, chunk, ctx.signal)
    if (reply.code === Response.skip) return 'skip'
    return verdict(st, 'data', reply)
  }
  const reader = body.stream({ skipHeaders: true }).getReader()
  let pending = Buffer.alloc(0)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (!done) pending = Buffer.concat([pending, value])
      while (pending.length >= BODY_CHUNK || (done && pending.length > 0)) {
        const out = await send(pending.subarray(0, BODY_CHUNK))
        pending = pending.subarray(BODY_CHUNK)
        if (out === 'skip') return undefined
        if (out !== undefined || st.messageDone) return out
      }
      if (done) return undefined
    }
  } finally {
    reader.releaseLock()
  }
}

/** Headers, end of headers, body chunks and end of message for one milter; applies its modifications. */
async function message(ctx: TxnCtx, st: MilterState, conn: MilterConnection): Promise<Decision | undefined> {
  const txn = ctx.txn as Transaction<MessageBody>
  const body = txn.body as MessageBody
  const n = conn.negotiated
  const lead = (n.protocol & Protocol.headerLeadingSpace) !== 0
  for (const f of txn.headers.fields()) {
    const d = await step(
      ctx,
      st,
      conn,
      'data',
      Command.header,
      cstrings(f.name, headerValue(f.raw, lead)),
      null,
      Protocol.noHeaders,
      Protocol.noReplyHeader,
    )
    if (d !== undefined || st.messageDone) return d
  }
  const eoh = await step(
    ctx,
    st,
    conn,
    'data',
    Command.endOfHeaders,
    undefined,
    'endOfHeaders',
    Protocol.noEndOfHeaders,
    Protocol.noReplyEndOfHeaders,
  )
  if (eoh !== undefined || st.messageDone) return eoh
  if (!(n.protocol & Protocol.noBody)) {
    const d = await sendBody(ctx, st, conn, body)
    if (d !== undefined || st.messageDone) return d
  }
  const values = macroValues(ctx, n.macros.endOfMessage ?? DEFAULT_MACROS.endOfMessage)
  if (values.size) conn.post(Command.macro, encodeMacros(Command.bodyEnd, values))
  const eom = await conn.endOfMessage(ctx.signal)
  st.inMessage = false
  const d = verdict(st, 'data', eom.reply)
  if (d !== undefined || st.discard) return d
  const held = await applyModifications(ctx, eom.modifications, n, ctx.log)
  return held === null ? undefined : { action: 'quarantine', reason: `${st.spec.name}: ${held}` }
}

/**
 * The milter client (Sendmail milter protocol v6, the MTA side): every `[milter.<name>]` of external.ini, in file
 * order, at the stages it lists. A milter's refusal is the hook's decision; an unreachable, slow or broken milter
 * gets its `on_error` (tempfail: 451 4.7.1 for the rest of the session, as Postfix's milter_default_action).
 */
export const milterPlugin = definePluginFor<H>()<ExternalConfig>({
  name: 'milter',
  config: { file: EXTERNAL_INI, schema: externalConfigSchema },
  hooks: {
    connect(ctx) {
      const s = ctx.session
      return runStage(ctx, 'connect', (st, conn) =>
        step(
          ctx,
          st,
          conn,
          'connect',
          Command.connect,
          encodeConnect(ptrName(s.remote) ?? `[${s.remote.ip}]`, s.remote.ip, s.remote.port),
          'connect',
          Protocol.noConnect,
          Protocol.noReplyConnect,
        ),
      ) as never
    },
    helo: (ctx, host) => hello(ctx, host) as never,
    ehlo: (ctx, host) => hello(ctx, host) as never,
    mail(ctx, from, p) {
      return runStage(ctx, 'mail', (st, conn) => {
        st.inMessage = true
        return step(
          ctx,
          st,
          conn,
          'mail',
          Command.mail,
          cstrings(`<${from.address}>`, ...params(p)),
          'mail',
          Protocol.noMail,
          Protocol.noReplyMail,
        )
      }) as never
    },
    rcpt(ctx, rcpt) {
      return runStage(ctx, 'rcpt', (st, conn) =>
        step(
          ctx,
          st,
          conn,
          'rcpt',
          Command.rcpt,
          cstrings(`<${rcpt.address.address}>`, ...params(rcpt.params)),
          'rcpt',
          Protocol.noRcpt,
          Protocol.noReplyRcpt,
          { rcpt },
        ),
      ) as never
    },
    data(ctx) {
      return runStage(ctx, 'data', (st, conn) =>
        conn.negotiated.version < 4
          ? Promise.resolve(undefined)
          : step(ctx, st, conn, 'data', Command.data, undefined, 'data', Protocol.noData, Protocol.noReplyData),
      ) as never
    },
    data_post: (ctx) => dataPost(ctx) as never,
    reset_transaction(ctx) {
      for (const st of statesOf(ctx)) {
        if (st.inMessage && st.conn?.alive) st.conn.post(Command.abort)
        Object.assign(st, { inMessage: false, messageDone: false, discard: false })
      }
    },
    disconnect(ctx) {
      for (const st of statesOf(ctx)) st.conn?.quit()
      sessions.delete(ctx.session)
    },
  },
})

async function dataPost(ctx: TxnCtx): Promise<Decision | undefined> {
  const states = statesOf(ctx)
  if (states.some((st) => st.discard || st.sessionDiscard)) return discarded(ctx, states)
  const d = await runStage(ctx, 'data', (st, conn) => message(ctx, st, conn))
  if (d !== undefined) return d
  if (states.some((st) => st.discard)) return discarded(ctx, states)
  return undefined
}

function hello(ctx: Ctx, host: string): Promise<Decision | undefined> {
  return runStage(ctx, 'ehlo', (st, conn) =>
    step(ctx, st, conn, 'ehlo', Command.helo, cstrings(host), 'helo', Protocol.noHelo, Protocol.noReplyHelo),
  )
}

function discarded(ctx: Ctx, states: readonly MilterState[]): Decision {
  const by = states.find((st) => st.discard || st.sessionDiscard) as MilterState
  ctx.log.info(`milter ${by.spec.name}: discard`)
  return { action: 'discard', reason: `milter ${by.spec.name}` }
}
