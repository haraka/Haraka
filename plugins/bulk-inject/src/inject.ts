import { randomBytes } from 'node:crypto'
import type {
  AuthIdentity,
  Cancellable,
  KeyValueStore,
  Logger,
  PrincipalId,
  SuppressionList,
  TraceId,
} from '@haraka/core'
import { Address, parseAddress, parseFrom } from '@haraka/email-address'
import { bytesStream } from '@haraka/core/blob'
import { type Destination, type EnqueueRequest, makeAddress, type QueueStore } from '@haraka/queue'
import { fingerprint, Idempotency } from './idempotency.ts'
import {
  attachmentPart,
  crlf,
  encodeText,
  formatAddress,
  headerFields,
  MessageError,
  messageId,
  mimeBody,
  rfc5322Date,
} from './mime.ts'
import { type InjectRecipient, type InjectRequest, parseInjectRequest, RequestError } from './request.ts'
import {
  literalTemplate,
  parseTemplate,
  renderTemplate,
  type Template,
  TemplateError,
  type TemplateLimits,
} from './template.ts'
import { type DomainOwner, type InjectToken, maySendAs, tokenOf } from './tokens.ts'

export interface InjectSettings {
  readonly maxRecipients: number
  /** Bytes of one recipient's message, as queued. */
  readonly maxMessageSize: number
  /** Recipients per minute per token, unless the token sets its own. */
  readonly rate: number
  readonly idempotencyWindowMs: number
  /** The header naming the egress pool (shaping `pool_selection.header`); null: requests may not name a pool. */
  readonly poolHeader: string | null
  readonly templateIterations: number
  readonly templateDepth: number
}

export interface InjectorDeps {
  readonly settings: () => InjectSettings
  /** The configured tokens by secret hash; read per request, so a reload revokes a token at once. */
  readonly tokens: () => ReadonlyMap<string, InjectToken> | Promise<ReadonlyMap<string, InjectToken>>
  /** Shared by every worker: idempotency keys and rate counters. */
  readonly kv: KeyValueStore
  readonly queue: () => QueueStore | undefined
  /** Where a recipient domain's mail goes (local delivery or outbound). */
  readonly route: (domain: string, signal?: Cancellable) => Promise<Destination>
  readonly domainOwner: DomainOwner
  /** Undefined: no suppression service, nothing is suppressed. */
  readonly suppression: () => SuppressionList | undefined
  /** DKIM-Signature header lines (CRLF-terminated) for a message from `domain`; '' when it has no key. */
  readonly sign: (message: Uint8Array, domain: string) => Promise<string>
  readonly log: Logger
  readonly now?: () => number
}

export type RecipientResult =
  | { readonly email: string; readonly status: 'queued'; readonly queue_id: string }
  | { readonly email: string; readonly status: 'suppressed'; readonly reason: string }
  | { readonly email: string; readonly status: 'invalid' | 'failed'; readonly error: string }

const CRLF = '\r\n'
/**
 * The bytes of messages one enqueueMany takes, each batch one commit and one fsync. Its messages are held in memory
 * until it is queued: 8 MiB batches cost a worker about 25 MB more at its peak than 1 MiB ones, for no gain that
 * matters (20 000 recipients/s either way).
 */
const CHUNK_BYTES = 1024 * 1024

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(`${JSON.stringify(body)}\n`, { status, headers: { 'content-type': 'application/json', ...headers } })
const problem = (status: number, error: string, headers: Record<string, string> = {}) =>
  json({ error }, status, headers)

/**
 * The pool header names a message may not carry: outbound picks the egress pool by that header for any authenticated
 * sender, so one in the content would bypass the token's `pools`. `X-Haraka-Pool` is always refused, as the name the
 * shaping docs use, also while `pool_header` is unset.
 */
const poolHeaders = (s: InjectSettings) =>
  new Set(['x-haraka-pool', ...(s.poolHeader ? [s.poolHeader.toLowerCase()] : [])])

const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase()

interface Templates {
  readonly subject: Template | null
  readonly text: Template | null
  readonly html: Template | null
  readonly headers: readonly (readonly [string, Template])[]
  readonly raw: Template | null
  readonly unsubscribe: Template | null
}

function compile(req: InjectRequest, limits: TemplateLimits): Templates {
  const t = (s: string | null) =>
    s === null ? null : req.dialect === 'static' ? literalTemplate(s) : parseTemplate(s, limits)
  const c = req.content
  return c.kind === 'raw'
    ? { subject: null, text: null, html: null, headers: [], raw: t(c.raw), unsubscribe: unsubscribeTemplate() }
    : {
        subject: t(c.subject),
        text: t(c.text),
        html: t(c.html),
        headers: c.headers.map(([n, v]) => [n, t(v) as Template] as const),
        raw: null,
        unsubscribe: unsubscribeTemplate(),
      }
  function unsubscribeTemplate() {
    return req.unsubscribe !== null && 'url' in req.unsubscribe ? t(req.unsubscribe.url) : null
  }
}

/** A plain address the queue can take: ASCII (no SMTPUTF8 here), `local@domain`. */
function checkAddress(email: string): string | null {
  if (/[^\x21-\x7e]/.test(email)) return 'not an ASCII address'
  try {
    parseAddress(email)
    return null
  } catch (err) {
    return `not an address: ${(err as Error).message}`
  }
}

/**
 * `POST /api/v1/inject`: one template, many recipients. Each recipient's copy is rendered, DKIM-signed for its From
 * domain and queued on its own (a per-recipient body cannot be shared), with the token's tenant, campaign and pool.
 */
export function createInjector(deps: InjectorDeps) {
  const now = deps.now ?? Date.now
  const idempotency = () => new Idempotency(deps.kv, deps.settings().idempotencyWindowMs)

  /** Fixed one-minute windows per token in the shared store: every worker counts against the same limit. */
  async function overRate(token: InjectToken, n: number): Promise<number | null> {
    const limit = token.rate ?? deps.settings().rate
    const t = now()
    const window = Math.floor(t / 60_000)
    const used = await deps.kv.incr(`bulk-inject:rate:${token.name}:${window}`, n, 120)
    return used > limit ? Math.ceil(((window + 1) * 60_000 - t) / 1000) : null
  }

  async function build(
    token: InjectToken,
    req: InjectRequest,
    templates: Templates,
    attachments: readonly string[],
    r: InjectRecipient,
    limits: TemplateLimits,
  ): Promise<{ message: string; fromDomain: string }> {
    const data = { ...req.substitutions, ...r.substitutions }
    const render = (t: Template, html = false) => renderTemplate(t, data, { escape: html, limits })
    const unsubscribe: string[] = []
    if (req.unsubscribe !== null) {
      const url =
        templates.unsubscribe === null
          ? (deps.suppression() as SuppressionList).unsubscribeUrl(token.tenant, r.email)
          : render(templates.unsubscribe)
      let https = false
      try {
        https = new URL(url).protocol === 'https:'
      } catch {}
      // RFC 8058 §3.1: the one-click URI must be HTTPS
      if (!https || /[\s<>]/.test(url)) throw new MessageError('the unsubscribe URL must be an https URL')
      unsubscribe.push(`List-Unsubscribe: <${url}>`, 'List-Unsubscribe-Post: List-Unsubscribe=One-Click')
    }
    const c = req.content
    if (c.kind === 'raw') {
      const text = crlf(render(templates.raw as Template))
      if (!text.includes(`${CRLF}${CRLF}`)) throw new MessageError('the raw message has no header/body separator')
      const fields = headerFields(text)
      const from = fields.filter((f) => f.name === 'from')
      if (from.length !== 1) throw new MessageError('the raw message needs exactly one From field')
      let senders: string[] = []
      try {
        senders = parseFrom((from[0] as { value: string }).value).map((a) => (a instanceof Address ? a.address : ''))
      } catch {}
      if (senders.length === 0 || senders.some((s) => s === ''))
        throw new MessageError('the raw message From field is not a list of addresses')
      for (const s of senders)
        if (!(await maySendAs(token, domainOf(s), deps.domainOwner)))
          throw new MessageError(`From ${s}: not a domain of this token`)
      const pools = poolHeaders(deps.settings())
      const pool = fields.find((f) => pools.has(f.name))
      if (pool) throw new MessageError(`the raw message may not carry ${pool.name}: name the pool in the request`)
      if (unsubscribe.length > 0 && fields.some((f) => f.name.startsWith('list-unsubscribe')))
        throw new MessageError('the raw message already has List-Unsubscribe')
      const fromDomain = domainOf(senders[0] as string)
      const added = [
        ...(fields.some((f) => f.name === 'date') ? [] : [`Date: ${rfc5322Date(now())}`]),
        ...(fields.some((f) => f.name === 'message-id') ? [] : [`Message-ID: ${messageId(fromDomain)}`]),
        ...unsubscribe,
      ]
      return { message: added.map((l) => `${l}${CRLF}`).join('') + text, fromDomain }
    }
    const fromDomain = domainOf(c.from.email)
    const lines = [
      `From: ${formatAddress(c.from.email, c.from.name)}`,
      `To: ${formatAddress(r.email, r.name)}`,
      ...(c.replyTo ? [`Reply-To: ${formatAddress(c.replyTo.email, c.replyTo.name)}`] : []),
      `Subject: ${encodeText('Subject', render(templates.subject as Template))}`,
      `Date: ${rfc5322Date(now())}`,
      `Message-ID: ${messageId(fromDomain)}`,
      ...templates.headers.map(([n, t]) => `${n}: ${encodeText(n, render(t))}`),
      ...unsubscribe,
      'MIME-Version: 1.0',
    ]
    const body = mimeBody({
      text: templates.text && render(templates.text),
      html: templates.html && render(templates.html, true),
      attachments,
    })
    return { message: `${lines.join(CRLF)}${CRLF}${body}`, fromDomain }
  }

  async function run(
    token: InjectToken,
    req: InjectRequest,
    templates: Templates,
    queue: QueueStore,
    remoteIp: string | null,
    traceId: TraceId,
    log: Logger,
  ): Promise<RecipientResult[]> {
    const s = deps.settings()
    const limits: TemplateLimits = {
      maxOutput: s.maxMessageSize,
      maxIterations: s.templateIterations,
      maxDepth: s.templateDepth,
    }
    const results: (RecipientResult | null)[] = req.recipients.map(() => null)
    const seen = new Set<string>()
    const valid: number[] = []
    req.recipients.forEach((r, i) => {
      const error = checkAddress(r.email)
      const key = r.email.toLowerCase()
      if (error !== null) results[i] = { email: r.email, status: 'invalid', error }
      else if (seen.has(key)) results[i] = { email: r.email, status: 'invalid', error: 'duplicate recipient' }
      else {
        seen.add(key)
        valid.push(i)
      }
    })
    const list = deps.suppression()
    const suppressed = list
      ? await list.check(
          token.tenant,
          valid.map((i) => (req.recipients[i] as InjectRecipient).email),
        )
      : []
    const todo = valid.filter((i, k) => {
      const entry = suppressed[k]
      if (!entry) return true
      results[i] = { email: (req.recipients[i] as InjectRecipient).email, status: 'suppressed', reason: entry.reason }
      return false
    })
    const c = req.content
    const attachments = c.kind === 'structured' ? c.attachments.map(attachmentPart) : []
    const plain = (email: string) => {
      const a = parseAddress(email)
      return makeAddress({ address: a.address, user: a.user, host: a.host, original: email })
    }
    const mailFrom = plain(req.envelopeFrom)
    const auth: AuthIdentity = {
      principal: `bulk-inject:${token.name}` as PrincipalId,
      account: null,
      username: token.name,
      authzid: null,
      mechanism: 'bearer',
      credential: 'token',
      tenant: token.tenant,
      domain: null,
    }
    const failed = (r: InjectRecipient, step: string, err: unknown): RecipientResult => {
      log.error(`${step} the message to ${r.email} failed: ${(err as Error).message}`)
      return { email: r.email, status: 'failed', error: `${step} failed; retry this recipient` }
    }
    const routes = new Map<string, Promise<Destination>>()
    const routeOf = (domain: string) => {
      let d = routes.get(domain)
      if (d === undefined) {
        d = deps.route(domain)
        routes.set(domain, d)
      }
      return d
    }
    const message = async (i: number): Promise<RecipientResult | { req: EnqueueRequest; size: number }> => {
      const r = req.recipients[i] as InjectRecipient
      let bytes: Buffer
      try {
        const { message, fromDomain } = await build(token, req, templates, attachments, r, limits)
        const signed = Buffer.from(message)
        if (signed.length > s.maxMessageSize) throw new MessageError(`message over ${s.maxMessageSize} bytes`)
        bytes = Buffer.concat([Buffer.from(await deps.sign(signed, fromDomain)), signed])
      } catch (err) {
        if (err instanceof MessageError || err instanceof TemplateError)
          return { email: r.email, status: 'invalid', error: err.message }
        // others may be queued already: this recipient fails, the batch goes on
        return failed(r, 'building', err)
      }
      const address = plain(r.email)
      try {
        const queued: EnqueueRequest = {
          traceId,
          tenant: token.tenant,
          mailFrom,
          mailParams: bytes.some((b) => b > 0x7f) ? { BODY: '8BITMIME' } : {},
          rcpts: [{ address, params: {}, destination: await routeOf((address.host as string).toLowerCase()) }],
          ...(req.campaign !== null && { campaign: req.campaign }),
          ...(req.pool !== null && { pool: req.pool }),
          notes: { bulk_inject: { token: token.name } },
          origin: { session: null, txn: null, remoteIp, auth },
          dsn: {},
          body: bytesStream(bytes),
        }
        return { req: queued, size: bytes.length }
      } catch (err) {
        return failed(r, 'queueing', err)
      }
    }
    // each chunk is one enqueueMany: one body blob, one commit and one fsync for all its recipients
    let chunk: { i: number; req: EnqueueRequest }[] = []
    let chunkBytes = 0
    const flush = async () => {
      const batch = chunk
      chunk = []
      chunkBytes = 0
      try {
        const queued = await queue.enqueueMany(batch.map((x) => x.req))
        for (const [k, { i }] of batch.entries())
          results[i] = {
            email: (req.recipients[i] as InjectRecipient).email,
            status: 'queued',
            queue_id: queued[k]?.[0]?.id as string,
          }
      } catch (err) {
        for (const { i } of batch) results[i] = failed(req.recipients[i] as InjectRecipient, 'queueing', err)
      }
    }
    for (const i of todo) {
      const m = await message(i)
      if ('status' in m) {
        results[i] = m
        continue
      }
      chunk.push({ i, req: m.req })
      chunkBytes += m.size
      if (chunkBytes >= CHUNK_BYTES) await flush()
    }
    if (chunk.length) await flush()
    return results as RecipientResult[]
  }

  return {
    async handle(request: Request, signal: Cancellable, client?: { readonly ip: string }): Promise<Response> {
      const p = new URL(request.url).pathname
      if (p !== '/api/v1/inject' && p !== '/api/v1/inject/') return problem(404, 'not found')
      if (request.method !== 'POST') return problem(405, 'method not allowed', { allow: 'POST' })
      const token = tokenOf(await deps.tokens(), request.headers.get('authorization'))
      if (token === null) return problem(401, 'a valid injection token is required', { 'www-authenticate': 'Bearer' })
      const s = deps.settings()
      const text = await request.text()
      let req: InjectRequest
      let templates: Templates
      try {
        let body: unknown
        try {
          body = JSON.parse(text)
        } catch {
          throw new RequestError('the body is not JSON')
        }
        req = parseInjectRequest(body, s.maxRecipients, request.headers.get('idempotency-key'))
        templates = compile(req, {
          maxOutput: s.maxMessageSize,
          maxIterations: s.templateIterations,
          maxDepth: s.templateDepth,
        })
        const sender = checkAddress(req.envelopeFrom)
        if (sender !== null) throw new RequestError(`envelope_from: ${sender}`)
        if (req.content.kind === 'structured') {
          for (const [what, a] of [
            ['content.from', req.content.from],
            ['content.reply_to', req.content.replyTo],
          ] as const) {
            const bad = a && checkAddress(a.email)
            if (bad) throw new RequestError(`${what}: ${bad}`)
          }
        }
        if (req.unsubscribe !== null && 'builtin' in req.unsubscribe && deps.suppression() === undefined)
          throw new RequestError('unsubscribe.builtin needs the suppression service')
        const pools = poolHeaders(s)
        if (req.content.kind === 'structured')
          for (const [n] of req.content.headers)
            if (pools.has(n.toLowerCase())) throw new RequestError(`content.headers: ${n} is set by the pool field`)
      } catch (err) {
        // RequestError, TemplateError: the checks above are pure, so whatever they throw is about this request
        return problem(400, (err as Error).message)
      }
      const senders = [req.envelopeFrom, ...(req.content.kind === 'structured' ? [req.content.from.email] : [])]
      for (const a of senders)
        if (!(await maySendAs(token, domainOf(a), deps.domainOwner, signal)))
          return problem(403, `${a}: not a domain of this token`)
      if (req.pool !== null && !token.pools.includes(req.pool))
        return problem(403, `pool ${req.pool} is not allowed for this token`)
      const queue = deps.queue()
      if (queue === undefined) return problem(503, 'the queue is not running')
      const traceId = randomBytes(8).toString('hex') as TraceId
      const log = deps.log.child({ scope: 'admin', origin: 'bulk-inject', trace_id: traceId })
      const idem = req.idempotencyKey === null ? null : idempotency()
      const print = fingerprint(text)
      if (idem !== null) {
        const claim = await idem.claim(token.name, req.idempotencyKey as string)
        if (claim.kind === 'busy') return problem(409, 'a request with this idempotency key is still running')
        if (claim.kind === 'done') {
          if (claim.response.fingerprint !== print)
            return problem(422, 'this idempotency key was used with a different request')
          return json(claim.response.body, claim.response.status, { 'idempotent-replayed': 'true' })
        }
      }
      const retryAfter = await overRate(token, req.recipients.length)
      if (retryAfter !== null) {
        await idem?.release(token.name, req.idempotencyKey as string)
        return problem(429, `over ${token.rate ?? s.rate} recipients per minute`, { 'retry-after': String(retryAfter) })
      }
      // Past the claim nothing listens to the client's signal: a disconnect must not leave half a batch queued without
      // the stored response a retry would read.
      let results: RecipientResult[]
      try {
        results = await run(token, req, templates, queue, client?.ip ?? null, traceId, log)
      } catch (err) {
        await idem?.release(token.name, req.idempotencyKey as string)
        throw err
      }
      const count = (status: RecipientResult['status']) => results.filter((r) => r.status === status).length
      const body = {
        trace_id: traceId,
        campaign: req.campaign,
        queued: count('queued'),
        suppressed: count('suppressed'),
        invalid: count('invalid'),
        failed: count('failed'),
        recipients: results,
      }
      await idem?.finish(token.name, req.idempotencyKey as string, { fingerprint: print, status: 200, body })
      log.info(
        `token=${token.name} tenant=${token.tenant ?? '-'} campaign=${req.campaign ?? '-'} queued=${body.queued} suppressed=${body.suppressed} invalid=${body.invalid} failed=${body.failed}`,
      )
      return json(body)
    },
  }
}
