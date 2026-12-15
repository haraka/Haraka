import { randomBytes, randomUUID } from 'node:crypto'
import { Address } from '@haraka/email-address'
import {
  type Address as CoreAddress,
  createNotes,
  type EnvelopeEditor,
  type HookKernel,
  type Notes,
  type ResultStore,
  type SessionId,
  SERVER_SCOPE,
  type TraceId,
  type Transaction,
  type TransactionId,
} from '#core'
import { logger, type outbound } from '#v3'
import type { GeneratedMessage, PrepareGenerated } from '#outbound'
import type { QueueStore } from '#queue'
import HarakaResults from '@haraka/results'
import type { HarakaHooks } from '../hooks.ts'
import { jsonNotes } from '../queue-default.ts'
import { MessageBody } from '../smtp/body.ts'
import type { DeliveryRules } from '../smtp/session.ts'
import { Changes } from '../smtp/state.ts'
import { compatTransaction } from './compat.ts'
import { bindLegacy } from './plugins.ts'

/** In postel mode: an address the server accepted (an `Address` a v3 plugin hands back) is not refused again here. */
const address = (a: unknown): CoreAddress => {
  // address-rfc2821's shape (a plugin with address_shape = rfc2821) has `address()` as a method
  const field = typeof a === 'string' ? a : (a as { address?: unknown }).address
  const text = typeof field === 'function' ? String(field.call(a)) : String(field ?? a)
  return new Address(text.startsWith('<') ? text : `<${text}>`, { postel: true }) as unknown as CoreAddress
}

const CR = 0x0d
const LF = 0x0a
const DOT = 0x2e
const CRLF = Buffer.from('\r\n')

interface SendOptions {
  readonly notes?: Record<string, unknown>
  readonly dot_stuffed?: boolean
  readonly remove_msgid?: boolean
  readonly remove_date?: boolean
}

/**
 * A message body a v3 plugin hands to `send_email`: a string, a Buffer, a transaction's message_stream, or a readable
 * stream (a quarantine file). Stream chunks are joined before decoding, so no byte is lost at a chunk boundary.
 */
async function bytesOf(contents: unknown, dotStuffed: boolean): Promise<Buffer> {
  if (typeof contents === 'string') return Buffer.from(contents)
  if (contents instanceof Uint8Array) return Buffer.from(contents)
  const stream = contents as { get_data?(o: object, cb: (b: Buffer) => void): unknown } & AsyncIterable<
    Uint8Array | string
  >
  if (stream.get_data) {
    const get = stream.get_data.bind(stream)
    return new Promise((resolve, reject) => {
      // the callback never runs when the read fails; the promise a 3.5+ message_stream returns says so
      const read = get({ dot_stuffed: !dotStuffed }, resolve)
      if (read instanceof Promise) read.catch(reject)
    })
  }
  const chunks: (Uint8Array | string)[] = []
  for await (const c of stream) chunks.push(c)
  if (typeof chunks[0] === 'string') return Buffer.from(chunks.join(''))
  return Buffer.concat(chunks as Uint8Array[])
}

/**
 * Lines as the queue holds them (dot-unstuffed, CRLF), like a message received over SMTP. A run of CRs before LF is one
 * line end; any other CR is one too, because a peer that reads a lone CR as a line end would see one there (v3 #3686).
 * Text after such a CR was not at a line start for the caller, so it was never dot-stuffed.
 */
function queueLines(bytes: Buffer, dotStuffed: boolean): Buffer[] {
  const lines: Buffer[] = []
  for (let start = 0; start < bytes.length; ) {
    const lf = bytes.indexOf(LF, start)
    const next = lf < 0 ? bytes.length : lf + 1
    let end = lf < 0 ? bytes.length : lf
    while (end > start && bytes[end - 1] === CR) end--
    const from = dotStuffed && bytes[start] === DOT ? start + 1 : start
    // searched within the line: searching the rest of the buffer makes a body without CRs quadratic
    const line = bytes.subarray(from, end)
    let at = 0
    for (let cr = line.indexOf(CR); cr >= 0; cr = line.indexOf(CR, at)) {
      lines.push(line.subarray(at, cr))
      at = cr + 1
    }
    lines.push(line.subarray(at))
    start = next
  }
  return lines
}

/** The header field a line starts, lower-cased; null for a continuation line. */
const fieldName = (line: Buffer): string | null => {
  if (line[0] === 0x20 || line[0] === 0x09) return null
  const colon = line.indexOf(':')
  return colon < 0 ? null : line.subarray(0, colon).toString('latin1').trim().toLowerCase()
}

/** The queued body; `remove_msgid` and `remove_date` drop those fields when resending from a quarantine (v3 #3684). */
async function queueBody(contents: unknown, options: SendOptions): Promise<Buffer> {
  const lines = queueLines(await bytesOf(contents, options.dot_stuffed === true), options.dot_stuffed === true)
  const remove = new Set([...(options.remove_msgid ? ['message-id'] : []), ...(options.remove_date ? ['date'] : [])])
  const out: Buffer[] = []
  let inHeader = remove.size > 0
  let dropping = false
  for (const line of lines) {
    if (inHeader) {
      if (line.length === 0) inHeader = false
      else {
        const name = fieldName(line)
        if (name !== null) dropping = remove.has(name)
        if (dropping) continue
      }
    }
    out.push(line, CRLF)
  }
  return Buffer.concat(out)
}

const fixedEnvelope = (): never => {
  throw new Error('the envelope of a generated message cannot change')
}

/** A message the server generated or a v3 plugin sent, as a transaction with no session (v3 `createTransaction(null)`). */
class GeneratedTransaction implements Transaction<MessageBody> {
  readonly session = randomUUID().toUpperCase() as SessionId
  readonly id = `${this.session}.1` as TransactionId
  readonly traceId = randomBytes(16).toString('hex') as TraceId
  readonly tenant = null
  readonly scope = SERVER_SCOPE
  readonly startedAt = Date.now()
  readonly relaying = false
  readonly mailParams = {}
  readonly changes = new Changes()
  readonly decisions = []
  readonly envelope: EnvelopeEditor = {
    setMailFrom: fixedEnvelope,
    addRecipient: fixedEnvelope,
    replaceRecipient: fixedEnvelope,
    removeRecipient: fixedEnvelope,
  }
  readonly body = new MessageBody()
  readonly mailFrom: CoreAddress
  readonly rcpts: Transaction['rcpts']
  readonly notes: Notes
  // biome-ignore lint/suspicious/noExplicitAny: the v3 Transaction is untyped
  readonly legacy: any

  constructor(mail: GeneratedMessage) {
    this.mailFrom = mail.mailFrom
    this.rcpts = mail.rcpts.map((address) => ({ address, params: {}, status: 'accepted', scopeDomain: null }))
    this.legacy = compatTransaction(
      this.id,
      () => this.body.headers,
      () => this.body,
    )
    this.legacy.mail_from = mail.mailFrom
    this.legacy.rcpt_to = [...mail.rcpts]
    Object.assign(this.legacy.notes, mail.notes)
    this.notes = createNotes('transaction', this.legacy.notes)
    this.body.push(mail.message)
  }

  get headers() {
    return this.body.headers
  }

  get results(): ResultStore {
    return this.legacy.results
  }
}

/**
 * v3 `outbound.send_trans_email` for mail the server queues itself (DSNs, TLS reports) and mail v3 plugins send:
 * `pre_send_trans_email` runs on a transaction with no session, a v3 plugin's connection holding only that
 * transaction, as in v3. Its header and note edits are queued; verdicts and crashes are ignored, as v3's
 * `pre_send_trans_email_respond` ignored them.
 */
export function sendTransEmail(kernel: HookKernel<HarakaHooks>): PrepareGenerated {
  return async (mail) => {
    const txn = new GeneratedTransaction(mail)
    await txn.body.end()
    const connection = { transaction: txn.legacy }
    logger.add_log_methods(connection)
    txn.legacy.results = new HarakaResults(connection as never)
    bindLegacy(txn, { connection: connection as never })
    await kernel.lifecycle('pre_send_trans_email', txn, txn)
    return { ...mail, notes: jsonNotes(txn.legacy.notes), message: await txn.body.bytes() }
  }
}

/** v3 `outbound.send_email` into the v4 queue: local recipients to the delivery step, if any, the rest to outbound. */
export function queueSender(
  queue: QueueStore,
  rules: Pick<DeliveryRules, 'domain' | 'localDelivery'>,
  prepare?: PrepareGenerated,
): outbound.OutboundSender {
  return async ({ from, to, contents, options }) => {
    const signal = AbortSignal.timeout(30_000)
    const rcpts = []
    for (const t of Array.isArray(to) ? to : [to]) {
      const a = address(t)
      const domain = String(a.host).toLowerCase()
      const local = rules.localDelivery && (await rules.domain(domain, signal)) === 'local'
      rcpts.push({
        address: a,
        params: {},
        destination: local
          ? { class: 'local', domain, transport: 'store', relay: null }
          : { class: 'remote', domain, transport: 'smtp', relay: null },
      })
    }
    const opts = (options ?? {}) as SendOptions
    const mail: GeneratedMessage = {
      mailFrom: address(from),
      rcpts: rcpts.map((r) => r.address),
      notes: jsonNotes(opts.notes ?? {}),
      message: await queueBody(contents, opts),
    }
    const ready = prepare ? await prepare(mail) : mail
    const items = await queue.enqueue(
      {
        traceId: randomBytes(16).toString('hex') as TraceId,
        tenant: null,
        mailFrom: mail.mailFrom,
        mailParams: {},
        rcpts,
        notes: ready.notes,
        origin: { session: null, txn: null, remoteIp: null, auth: null },
        dsn: {},
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(ready.message)
            controller.close()
          },
        }),
      },
      signal,
    )
    return items.map((i) => i.id).join(',')
  }
}
