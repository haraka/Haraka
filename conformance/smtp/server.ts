import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import type { ListenerName, Logger, Reply, TlsCredentials } from '@haraka/core'
import {
  advertise,
  chunking,
  createExtensionRegistry,
  createServerEngine,
  dsn,
  eightBitMime,
  enhancedStatusCodes,
  pipelining,
  size,
  smtpUtf8,
  starttls,
  type SmtpServerEvent,
  type SmtpServerInput,
} from '@haraka/smtp'
import { createWireDriver, type DriverConnection, type ProxyOptions, type RunningListener } from '@haraka/wire'
import { textLogger } from './log.ts'

export interface MiniServerOptions {
  readonly host?: string
  readonly port?: number
  /** Recipient domains accepted (v3 `rcpt_to.in_host_list`); every other recipient gets 550. */
  readonly hostList?: readonly string[]
  readonly tls?: { readonly key: string | Uint8Array; readonly cert: string | Uint8Array } | null
  readonly implicitTls?: boolean
  readonly proxy?: ProxyOptions
  readonly maxMessageBytes?: number
  readonly maxErrors?: number
  readonly idleMs?: number
  readonly mode?: 'smtp' | 'lmtp'
  readonly me?: string
  readonly log?: Logger
  readonly logProtocol?: boolean
  /** Called with each accepted message (for tests). */
  readonly onMessage?: (message: { from: string; to: string[]; body: Buffer }) => void
}

const r = (code: number, text: string | string[], enhanced?: Reply['enhanced']): Reply => ({
  code,
  ...(enhanced && { enhanced }),
  lines: typeof text === 'string' ? [text] : text,
})

/**
 * The minimal v4 server for the v3 differential (task 3): engine + wire driver + a static accept policy that answers
 * the way v3.4.2 does with `rcpt_to.in_host_list` and a queue plugin that accepts (01 §2.5 texts).
 */
export async function startMiniServer(opts: MiniServerOptions = {}): Promise<RunningListener & { port: number }> {
  const me = opts.me ?? 'mini.test'
  const hosts = new Set((opts.hostList ?? ['example.com']).map((h) => h.toLowerCase()))
  const maxBytes = opts.maxMessageBytes ?? 26_214_400
  const log = opts.log ?? textLogger((l) => process.stderr.write(l), { scope: 'boot' }, 'warn')
  const extensions = createExtensionRegistry([
    pipelining,
    eightBitMime,
    smtpUtf8,
    size(maxBytes),
    ...(opts.tls && !opts.implicitTls ? [starttls] : []),
    enhancedStatusCodes,
    chunking,
    dsn,
  ])
  const creds = opts.tls
  const certStore = {
    name: 'mini',
    lookup: async (): Promise<TlsCredentials | null> =>
      creds ? { key: creds.key, cert: creds.cert, names: [me], notAfter: Number.MAX_SAFE_INTEGER } : null,
  }

  interface State {
    tls: boolean
    from: string
    to: string[]
    body: Buffer[]
    tooLarge: boolean
    remote: string
  }
  const states = new WeakMap<DriverConnection<SmtpServerInput>, State>()
  const reply = (conn: DriverConnection<SmtpServerInput>, reply: Reply, after?: 'starttls') =>
    conn.submit(after ? { type: 'reply', reply, after } : { type: 'reply', reply })

  const onEvent = (ev: SmtpServerEvent, conn: DriverConnection<SmtpServerInput>) => {
    const s = states.get(conn) as State
    switch (ev.type) {
      case 'protocol-error':
        if (ev.error === 'message-too-large') s.tooLarge = true
        conn.log.info(`protocol error ${ev.error}`)
        return
      case 'closed':
      case 'auth-response':
        return
      case 'data':
        if (!ev.last) {
          s.body.push(Buffer.from(ev.bytes))
          return
        }
        if (s.tooLarge) return reply(conn, r(552, 'Message too big!', '5.3.4'))
        opts.onMessage?.({ from: s.from, to: s.to, body: Buffer.concat(s.body) })
        if (opts.mode === 'lmtp') {
          return conn.submit({ type: 'lmtp-replies', replies: s.to.map((t) => r(250, `<${t}> delivered`, '2.1.5')) })
        }
        return reply(conn, r(250, `Message Queued (${randomUUID().toUpperCase()})`, '2.0.0'))
    }
    const c = ev.command
    switch (c.verb) {
      case 'EHLO':
      case 'LHLO': {
        const session = { tls: s.tls ? {} : null } as Parameters<typeof advertise>[1]
        return reply(
          conn,
          r(250, [`${me} Hello ${s.remote}, Haraka is at your service.`, ...advertise(extensions, session)]),
        )
      }
      case 'HELO':
        return reply(conn, r(250, `${me} Hello ${s.remote}, Haraka is at your service.`))
      case 'MAIL':
        s.from = c.from.raw
        s.to = []
        s.body = []
        s.tooLarge = false
        return reply(conn, r(250, `sender <${c.from.raw}> OK`, '2.1.0'))
      case 'RCPT': {
        const domain = c.to.raw.slice(c.to.raw.lastIndexOf('@') + 1).toLowerCase()
        if (!hosts.has(domain)) return reply(conn, r(550, `I cannot deliver mail for <${c.to.raw}>`, '5.1.1'))
        s.to.push(c.to.raw)
        return reply(conn, r(250, `recipient <${c.to.raw}> OK`, '2.1.5'))
      }
      case 'DATA':
        return reply(conn, r(354, 'go ahead, make my day'))
      case 'BDAT':
        if (!c.last) return reply(conn, r(250, `${c.size} octets received`, '2.0.0'))
        return
      case 'RSET':
        return reply(conn, r(250, 'OK', '2.0.0'))
      case 'NOOP':
        return reply(conn, r(250, 'OK', '2.0.0'))
      case 'QUIT':
        return reply(conn, r(221, `${me} closing connection. Have a jolly good day.`, '2.0.0'))
      case 'VRFY':
        return reply(conn, r(252, "Just try sending a mail and we'll see how it turns out...", '2.5.2'))
      case 'HELP':
        return reply(conn, r(250, 'Not implemented', '2.0.0'))
      case 'STARTTLS':
        s.tls = true
        return reply(conn, r(220, 'Go ahead.', '2.0.0'), 'starttls')
      default:
        return reply(conn, r(500, 'Unrecognized command', '5.5.1'))
    }
  }

  const listener = await createWireDriver().listen(
    {
      options: {
        listener: {
          name: 'mini' as ListenerName,
          protocol: opts.mode ?? 'smtp',
          host: opts.host ?? '127.0.0.1',
          port: opts.port ?? 0,
          implicitTls: opts.implicitTls ?? false,
        },
        tls: {
          mode: creds ? (opts.implicitTls ? 'implicit' : 'starttls') : 'none',
          certStore,
          handshakeTimeoutMs: 5000,
        },
        proxy: opts.proxy ?? { enabled: false, versions: [1, 2], trusted: [], headerTimeoutMs: 30_000 },
        timeouts: { idleMs: opts.idleMs ?? 300_000, writeStallMs: 30_000 },
        backpressure: { readHighWaterMark: 1 << 20, writeHighWaterMark: 1 << 20, corkPerTurn: true },
        logProtocol: opts.logProtocol ?? false,
      },
      reusePort: false,
      backlog: 511,
      handler: {
        createEngine: () =>
          createServerEngine({
            mode: opts.mode ?? 'smtp',
            extensions,
            maxCommandLine: 512,
            maxDataLine: 1000,
            maxMessageBytes: maxBytes,
            maxErrors: opts.maxErrors ?? 0,
            limits: {},
            bareLineEndings: 'reject',
            earlyTalkerDelayMs: 0,
          }),
        onOpen: (conn) => {
          states.set(conn, {
            tls: conn.info.tls !== null,
            from: '',
            to: [],
            body: [],
            tooLarge: false,
            remote: `[${conn.info.remote.ip}]`,
          })
          conn.submit({ type: 'banner', reply: r(220, `${me} ESMTP Haraka v4 ready`) })
        },
        onEvent,
      },
    },
    log,
  )
  return Object.assign(listener, { port: listener.info.port })
}

export async function main(argv: string[]): Promise<RunningListener> {
  const { values } = parseArgs({
    args: argv,
    options: { port: { type: 'string', default: '0' }, 'host-list': { type: 'string', default: 'example.com' } },
  })
  const server = await startMiniServer({ port: Number(values.port), hostList: values['host-list'].split(',') })
  process.stdout.write(`${JSON.stringify({ ready: true, smtpPort: server.info.port })}\n`)
  return server
}

if (import.meta.main) await main(process.argv.slice(2))
