import { createHmac } from 'node:crypto'
import type net from 'node:net'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { type EventBatch, type EventSink, HarakaError } from '@haraka/core'
import { publicAgent, publicFetch } from '@haraka/core/public-net'

export interface WebhookSinkOptions {
  readonly name: string
  readonly url: string
  /** The HMAC-SHA256 key of the `X-Haraka-Signature` header; null sends none. */
  readonly secret: string | null
  readonly timeoutMs: number
  /** Addresses reachable although not public (a collector on the LAN). */
  readonly allow?: net.BlockList
  /** The body goes gzipped, with `Content-Encoding: gzip`. */
  readonly gzip?: boolean
  /** Seam for tests; the default is `publicFetch`, the SSRF guard. */
  readonly fetch?: typeof publicFetch
  readonly now?: () => number
}

const gzip = promisify(zlib.gzip)

/** Answer bytes read so the connection can carry the next batch; past this the answer is dropped with its connection. */
const ANSWER_MAX = 64 * 1024

async function drain(body: ReadableStream<Uint8Array> | null): Promise<void> {
  let size = 0
  for await (const chunk of body ?? []) {
    size += chunk.byteLength
    if (size > ANSWER_MAX) return
  }
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`; the time in the signed text lets a receiver refuse replays. */
export function webhookSignature(secret: string, unixSeconds: number, body: string): string {
  const mac = createHmac('sha256', secret).update(`${unixSeconds}.${body}`).digest('hex')
  return `t=${unixSeconds},v1=${mac}`
}

/**
 * POSTs each batch as NDJSON; any 2xx acknowledges it. The signature covers the NDJSON, also when it goes gzipped, as
 * most receiving frameworks inflate the body before the handler sees it. The request goes through `publicFetch`, so the URL reaches only
 * public addresses (or `allow`), checked on the address connected to, and a redirect is a failure.
 */
export function webhookSink(o: WebhookSinkOptions): EventSink {
  const fetchImpl = o.fetch ?? publicFetch
  const now = o.now ?? Date.now
  // one TLS handshake per connection, not per batch
  const agent = publicAgent(o.url, o.allow)
  return {
    name: o.name,
    async send(batch: EventBatch, signal: AbortSignal) {
      const headers: Record<string, string> = {
        'content-type': 'application/x-ndjson',
        'x-haraka-event-count': String(batch.events.length),
      }
      if (o.secret) headers['x-haraka-signature'] = webhookSignature(o.secret, Math.floor(now() / 1000), batch.ndjson)
      if (o.gzip) headers['content-encoding'] = 'gzip'
      const res = await fetchImpl(
        o.url,
        {
          method: 'POST',
          headers,
          body: o.gzip ? await gzip(batch.ndjson) : batch.ndjson,
          signal: AbortSignal.any([signal, AbortSignal.timeout(o.timeoutMs)]),
        },
        { agent, ...(o.allow && { allow: o.allow }) },
      )
      await drain(res.body)
      if (res.status < 200 || res.status > 299)
        throw new HarakaError('SINK_REFUSED', `webhook ${o.name} answered ${res.status}`)
    },
    async close() {
      agent.destroy()
    },
  }
}
