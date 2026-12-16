import { randomBytes } from 'node:crypto'
import type { Cancellable, Services, TraceId } from 'haraka/core'
import { type DkimKeyStore, envelopeAddress, signMessage } from 'haraka/outbound'
import { type Destination, queueStoreRef } from 'haraka/queue'
import { directoryServiceRef } from 'haraka/sasl'

export interface SystemMailer {
  /** The server's name (config/me): the domain the mail is signed as. */
  readonly me: string
  readonly services: Services
  readonly keys?: DkimKeyStore
}

/** Signed as `me`, else its nearest parent domain with keys: the From domain, so DMARC passes at a remote recipient. */
async function signAsMe(keys: DkimKeyStore, me: string, message: Uint8Array): Promise<Uint8Array> {
  for (let d = me; d.includes('.'); d = d.slice(d.indexOf('.') + 1)) {
    const found = await keys.keys(d)
    if (found.length)
      return Buffer.concat([
        Buffer.from(
          signMessage(message, found)
            .map((s) => `DKIM-Signature:${s}\r\n`)
            .join(''),
        ),
        message,
      ])
  }
  return message
}

async function routeTo(services: Services, address: string): Promise<Destination> {
  const host = address.slice(address.lastIndexOf('@') + 1).toLowerCase()
  const d = await services.find(directoryServiceRef)?.domain(host)
  return d && d.kind !== 'relay'
    ? { class: 'local', domain: host, transport: 'store', relay: null }
    : { class: 'remote', domain: host, transport: 'smtp', relay: null }
}

/**
 * Queues mail the server wrote itself (an operator or account notice) with a null sender, so it never bounces. A
 * recipient in a local mail domain gets it here; any other through outbound.
 */
export async function queueSystemMail(
  o: SystemMailer,
  to: readonly string[],
  message: Uint8Array,
  signal?: Cancellable,
): Promise<void> {
  const queue = o.services.find(queueStoreRef)
  if (!queue) throw new Error('the queue is not running')
  const body = o.keys ? await signAsMe(o.keys, o.me, message) : message
  await queue.enqueue(
    {
      traceId: randomBytes(8).toString('hex') as TraceId,
      tenant: null,
      mailFrom: envelopeAddress(''),
      mailParams: {},
      rcpts: await Promise.all(
        to.map(async (a) => ({ address: envelopeAddress(a), params: {}, destination: await routeTo(o.services, a) })),
      ),
      notes: {},
      origin: { session: null, txn: null, remoteIp: null, auth: null },
      dsn: {},
      body: new ReadableStream({
        start(c) {
          c.enqueue(body)
          c.close()
        },
      }),
    },
    signal,
  )
}

/** A Message-ID for mail of `kind` from `me`. */
export const systemMessageId = (kind: string, me: string, now: number): string =>
  `<${kind}.${now}.${randomBytes(6).toString('hex')}@${me}>`
