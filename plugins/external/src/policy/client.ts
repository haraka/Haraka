import type net from 'node:net'
import { connectSocket, type SocketTarget } from '../socket.ts'

export type PolicyAttributes = Readonly<Record<string, string | number>>

const MAX_REPLY = 64 * 1024

/** Attribute lines and the empty line (SMTPD_POLICY_README "Protocol description"); newlines in values become spaces. */
export function encodeRequest(attrs: PolicyAttributes): string {
  let out = ''
  for (const [k, v] of Object.entries(attrs)) out += `${k}=${String(v).replace(/[\r\n]+/g, ' ')}\n`
  return `${out}\n`
}

/** `name=value` lines up to the empty line; the server answers at least `action=`. */
export function parseReply(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const l of text.split(/\r?\n/)) {
    const eq = l.indexOf('=')
    if (eq <= 0) throw new Error(`policy reply line without '=': ${l}`)
    out[l.slice(0, eq)] = l.slice(eq + 1)
  }
  return out
}

class PolicyConnection {
  readonly socket: net.Socket
  #buf = ''
  #waiter: { resolve(r: string): void; reject(e: Error): void } | null = null
  #dead: Error | null = null
  idle: NodeJS.Timeout | undefined

  constructor(socket: net.Socket) {
    this.socket = socket
    socket.setEncoding('utf8')
    socket.on('data', (d: string) => {
      this.#buf += d
      for (let end = this.#buf.search(/\r?\n\r?\n/); end >= 0; end = this.#buf.search(/\r?\n\r?\n/)) {
        const reply = this.#buf.slice(0, end)
        this.#buf = this.#buf.slice(end).replace(/^\r?\n\r?\n/, '')
        const w = this.#waiter
        this.#waiter = null
        if (w === null) return this.#kill(new Error('unexpected policy reply'))
        w.resolve(reply)
      }
      if (this.#buf.length > MAX_REPLY) this.#kill(new Error('policy reply too long'))
    })
    const end = (err: Error | boolean) =>
      this.#kill(err instanceof Error ? err : new Error('policy server closed the connection'))
    socket.on('error', end).on('close', end)
  }

  get alive(): boolean {
    return this.#dead === null
  }

  #kill(err: Error): void {
    if (this.#dead !== null) return
    this.#dead = err
    clearTimeout(this.idle)
    this.socket.destroy()
    const w = this.#waiter
    this.#waiter = null
    w?.reject(err)
  }

  ask(request: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) this.#kill(signal.reason as Error)
    if (this.#dead !== null) return Promise.reject(this.#dead)
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => this.#kill(new Error(`policy server timed out after ${timeoutMs} ms`)), timeoutMs)
      const onAbort = () => this.#kill(signal?.reason as Error)
      signal?.addEventListener('abort', onAbort, { once: true })
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      this.#waiter = {
        resolve: (r) => {
          done()
          resolve(r)
        },
        reject: (e) => {
          done()
          reject(e)
        },
      }
      this.socket.write(request)
    })
  }

  close(): void {
    this.#kill(new Error('closed'))
  }
}

/**
 * A Postfix policy-delegation client for one server: connections are reused across requests (one request at a time
 * each) and closed after `idleMs` idle (Postfix: smtpd_policy_service_max_idle). A request that fails on a reused connection, which the server may have
 * closed while idle, is retried once on a new one.
 */
export class PolicyClient {
  readonly #target: SocketTarget
  readonly #timeoutMs: number
  readonly #idleMs: number
  readonly #idle: PolicyConnection[] = []

  constructor(target: SocketTarget, timeoutMs: number, idleMs = 60_000) {
    this.#target = target
    this.#timeoutMs = timeoutMs
    this.#idleMs = idleMs
  }

  async query(attrs: PolicyAttributes, signal?: AbortSignal): Promise<Record<string, string>> {
    const request = encodeRequest(attrs)
    for (;;) {
      const reused = this.#idle.pop()
      const conn = reused ?? new PolicyConnection(await connectSocket(this.#target, this.#timeoutMs, signal))
      clearTimeout(conn.idle)
      let text: string
      try {
        text = await conn.ask(request, this.#timeoutMs, signal)
      } catch (err) {
        if (reused !== undefined && !signal?.aborted && !/timed out/.test((err as Error).message)) continue
        throw err
      }
      this.#release(conn)
      return parseReply(text)
    }
  }

  #release(conn: PolicyConnection): void {
    if (!conn.alive) return
    conn.idle = setTimeout(() => {
      const i = this.#idle.indexOf(conn)
      if (i >= 0) this.#idle.splice(i, 1)
      conn.close()
    }, this.#idleMs)
    conn.idle.unref()
    this.#idle.push(conn)
  }

  close(): void {
    for (const c of this.#idle.splice(0)) c.close()
  }
}
