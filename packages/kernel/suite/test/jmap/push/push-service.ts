import { createECDH } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { toBase64url } from '../../../src/jmap/push/base64url.ts'
import { decryptWebPush, type WebPushReceiverKeys } from '../../../src/jmap/push/ece.ts'
import { type VerifiedVapid, verifyVapidHeader } from '../../../src/jmap/push/vapid.ts'

export interface Received {
  path: string
  headers: IncomingMessage['headers']
  vapid?: VerifiedVapid
  payload: string
}

export interface Subscription {
  path: string
  url: string
  /** RFC 8620 PushSubscription.keys, as the client would hand them to the JMAP server. */
  keys?: { p256dh: string; auth: string }
  receiver?: WebPushReceiverKeys
}

/**
 * An RFC 8030 push service on 127.0.0.1: verifies VAPID (and, when a subscription was restricted, the RFC 8292 §4 key),
 * decrypts aes128gcm with the user agent keys, and answers per path: /gone/* 410, /missing/* 404, /busy/* 429.
 */
export class PushService {
  readonly received: Received[] = []
  readonly #server: Server
  readonly #receivers = new Map<string, WebPushReceiverKeys>()
  readonly #restricted = new Map<string, Uint8Array>()
  retryAfter = '30'

  private constructor(server: Server) {
    this.#server = server
    server.on('request', (req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const path = req.url ?? '/'
        const answer = (status: number, headers: Record<string, string> = {}) => res.writeHead(status, headers).end()
        if (path.startsWith('/gone/')) return answer(410)
        if (path.startsWith('/missing/')) return answer(404)
        if (path.startsWith('/busy/')) return answer(429, { 'Retry-After': this.retryAfter })
        if (req.method !== 'POST' || req.headers.ttl === undefined) return answer(400)
        const entry: Received = { path, headers: req.headers, payload: '' }
        if (req.headers.authorization) {
          try {
            entry.vapid = verifyVapidHeader(req.headers.authorization, this.url(path))
          } catch {
            return answer(401)
          }
        }
        const restricted = this.#restricted.get(path)
        if (restricted && (!entry.vapid || toBase64url(entry.vapid.publicKey) !== toBase64url(restricted)))
          return answer(403)
        let body: Uint8Array = Buffer.concat(chunks)
        if (req.headers['content-encoding'] === 'aes128gcm') {
          const receiver = this.#receivers.get(path)
          if (!receiver) return answer(400)
          body = decryptWebPush(body, receiver)
        }
        entry.payload = new TextDecoder().decode(body)
        this.received.push(entry)
        answer(201, { Location: `/message/${this.received.length}` })
      })
    })
  }

  static async start(): Promise<PushService> {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return new PushService(server)
  }

  url(path: string): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}${path}`
  }

  /** Creates a subscription the way a user agent would; `encrypted: false` gives one without keys. */
  subscribe(path: string, opts: { encrypted?: boolean; applicationServerKey?: Uint8Array } = {}): Subscription {
    if (opts.applicationServerKey) this.#restricted.set(path, opts.applicationServerKey)
    if (opts.encrypted === false) return { path, url: this.url(path) }
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    const receiver = {
      privateKey: ecdh.getPrivateKey(),
      publicKey: ecdh.getPublicKey(),
      auth: crypto.getRandomValues(new Uint8Array(16)),
    }
    this.#receivers.set(path, receiver)
    return {
      path,
      url: this.url(path),
      keys: { p256dh: toBase64url(receiver.publicKey), auth: toBase64url(receiver.auth) },
      receiver,
    }
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.#server.close(() => resolve()))
  }
}
