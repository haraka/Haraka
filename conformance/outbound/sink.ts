import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { EsmtpParams, ListenerName, Logger, Reply, TlsCredentials } from 'haraka/core'
import {
  advertise,
  auth,
  createExtensionRegistry,
  createServerEngine,
  dsn,
  eightBitMime,
  enhancedStatusCodes,
  pipelining,
  requireTls,
  type SmtpExtension,
  type SmtpServerEvent,
  type SmtpServerInput,
  size,
  smtpUtf8,
  starttls,
} from '@haraka/smtp'
import { createWireDriver, type DriverConnection } from 'haraka/wire'
import { textLogger } from '../smtp/log.ts'

const FIXTURES = path.join(import.meta.dirname, 'fixtures')
const pem = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf8')

/** The test CA and a leaf for `mx.example.test`, `*.mx.example.test`, `mta-sts.*`, `relay.test`, `localhost`, 127.0.0.1. */
export const testCerts = {
  ca: pem('ca.pem'),
  key: pem('mx.key'),
  cert: pem('mx.pem'),
  /** Self-signed, not chained to the test CA. */
  selfKey: pem('self.key'),
  selfCert: pem('self.pem'),
}

export interface SinkMessage {
  readonly from: string
  readonly mailParams: EsmtpParams
  readonly to: readonly string[]
  readonly rcptParams: readonly EsmtpParams[]
  readonly body: Buffer
  readonly connection: number
  readonly tls: boolean
  readonly authUser: string | null
  /** SHA-256 fingerprint of the certificate the client presented (`requestClientCert`). */
  readonly clientCert: string | null
}

export interface SinkOptions {
  /** Default 0: the OS picks one; read it back from `port`. */
  readonly port?: number
  readonly host?: string
  readonly me?: string
  readonly mode?: 'smtp' | 'lmtp'
  readonly tls?: { readonly key: string; readonly cert: string } | null
  /** Offer STARTTLS without a certificate, so every handshake fails. */
  readonly brokenTls?: boolean
  /** Ask the client for a certificate during the TLS handshake. */
  readonly requestClientCert?: boolean
  /** TLS from the first byte (RFC 8314) with `tls`; no STARTTLS then. */
  readonly implicitTls?: boolean
  readonly pipelining?: boolean
  /** Default true: advertise 8BITMIME. */
  readonly eightBitMime?: boolean
  readonly dsn?: boolean
  readonly requireTls?: boolean
  readonly maxSize?: number
  /** Offered AUTH PLAIN; the credentials accepted. */
  readonly auth?: { readonly user: string; readonly pass: string }
  readonly greeting?: Reply
  /** Answer per command; undefined = the default 250. */
  readonly onMail?: (from: string) => Reply | undefined
  readonly onRcpt?: (to: string, n: number) => Reply | undefined
  /** The reply after end of data; per recipient for LMTP. */
  readonly onData?: (msg: SinkMessage) => Reply | undefined
  readonly onLmtp?: (msg: SinkMessage, to: string) => Reply | undefined
  readonly ehloRefused?: boolean
  readonly log?: Logger
}

export interface Sink {
  readonly port: number
  readonly messages: SinkMessage[]
  /** Connections accepted so far. */
  readonly connections: () => number
  /** The most connections open at once. */
  readonly peak: () => number
  /** Every command line seen, `n: VERB ...` with the connection number. */
  readonly commands: string[]
  close(): Promise<void>
}

const r = (code: number, text: string, enhanced?: Reply['enhanced']): Reply => ({
  code,
  ...(enhanced && { enhanced }),
  lines: [text],
})

interface State {
  readonly n: number
  tls: boolean
  from: string
  mailParams: EsmtpParams
  to: string[]
  rcptParams: EsmtpParams[]
  body: Buffer[]
  user: string | null
}

/**
 * A scripted SMTP/LMTP receiver on the v4 server engine and wire driver: the peer outbound tests deliver to. It records
 * every message and command, and answers by the given rules.
 */
export async function startSink(opts: SinkOptions = {}): Promise<Sink> {
  const me = opts.me ?? 'sink.test'
  const exts: SmtpExtension[] = [
    ...(opts.pipelining === false ? [] : [pipelining]),
    ...(opts.eightBitMime === false ? [] : [eightBitMime]),
    smtpUtf8,
    size(opts.maxSize ?? 0),
    enhancedStatusCodes,
    ...(opts.dsn === false ? [] : [dsn]),
    ...((opts.tls && !opts.implicitTls) || opts.brokenTls ? [starttls] : []),
    ...(opts.requireTls ? [requireTls] : []),
    ...(opts.auth ? [auth(() => ['PLAIN'])] : []),
  ]
  const extensions = createExtensionRegistry(exts)
  const creds = opts.tls ?? null
  const messages: SinkMessage[] = []
  const commands: string[] = []
  let count = 0
  let open = 0
  let peak = 0
  const states = new WeakMap<DriverConnection<SmtpServerInput>, State>()
  const log = opts.log ?? textLogger(() => undefined, { scope: 'boot' }, 'emerg')
  const send = (conn: DriverConnection<SmtpServerInput>, reply: Reply, after?: 'starttls') =>
    conn.submit(after ? { type: 'reply', reply, after } : { type: 'reply', reply })

  const onEvent = (ev: SmtpServerEvent, conn: DriverConnection<SmtpServerInput>) => {
    const s = states.get(conn) as State
    if (ev.type === 'data') {
      if (!ev.last) {
        s.body.push(Buffer.from(ev.bytes))
        return
      }
      const msg: SinkMessage = {
        from: s.from,
        mailParams: s.mailParams,
        to: s.to,
        rcptParams: s.rcptParams,
        body: Buffer.concat(s.body),
        connection: s.n,
        tls: s.tls,
        authUser: s.user,
        clientCert: conn.info.tls?.peer?.fingerprint256 ?? null,
      }
      messages.push(msg)
      if (opts.mode === 'lmtp') {
        return conn.submit({
          type: 'lmtp-replies',
          replies: s.to.map((t) => opts.onLmtp?.(msg, t) ?? r(250, `<${t}> delivered`, '2.1.5')),
        })
      }
      return send(conn, opts.onData?.(msg) ?? r(250, `queued as ${randomUUID()}`, '2.0.0'))
    }
    if (ev.type !== 'command') return
    commands.push(`${s.n}: ${ev.raw}${ev.pipelined ? ' [pipelined]' : ''}`)
    const c = ev.command
    switch (c.verb) {
      case 'EHLO':
      case 'LHLO': {
        if (opts.ehloRefused) return send(conn, r(502, 'no EHLO here', '5.5.1'))
        const session = { tls: s.tls ? {} : null } as Parameters<typeof advertise>[1]
        return send(conn, { code: 250, lines: [`${me} hello`, ...advertise(extensions, session)] })
      }
      case 'HELO':
        return send(conn, r(250, `${me} hello`))
      case 'MAIL': {
        s.from = c.from.raw
        s.mailParams = c.params
        s.to = []
        s.rcptParams = []
        s.body = []
        return send(conn, opts.onMail?.(c.from.raw) ?? r(250, 'sender ok', '2.1.0'))
      }
      case 'RCPT': {
        const reply = opts.onRcpt?.(c.to.raw, s.to.length) ?? r(250, 'recipient ok', '2.1.5')
        if (reply.code < 300) {
          s.to.push(c.to.raw)
          s.rcptParams.push(c.params)
        }
        return send(conn, reply)
      }
      case 'DATA':
        return send(conn, s.to.length ? r(354, 'go ahead') : r(554, 'no valid recipients', '5.5.1'))
      case 'RSET':
        s.to = []
        return send(conn, r(250, 'reset', '2.0.0'))
      case 'QUIT':
        return send(conn, r(221, 'bye', '2.0.0'))
      case 'STARTTLS':
        s.tls = true
        return send(conn, r(220, 'go ahead', '2.0.0'), 'starttls')
      case 'AUTH': {
        const [, user = '', pass = ''] = Buffer.from(c.initialResponse ?? '', 'base64')
          .toString()
          .split('\0')
        const good = user === opts.auth?.user && pass === opts.auth?.pass
        if (good) s.user = user
        return send(conn, good ? r(235, 'ok', '2.7.0') : r(535, 'bad credentials', '5.7.8'))
      }
      default:
        return send(conn, r(502, `${c.verb} not implemented`, '5.5.1'))
    }
  }

  const certStore = {
    name: 'sink',
    lookup: async (): Promise<TlsCredentials | null> =>
      creds ? { key: creds.key, cert: creds.cert, names: [me], notAfter: Number.MAX_SAFE_INTEGER } : null,
  }
  const driver = createWireDriver()
  const running = await driver.listen(
    {
      options: {
        listener: {
          name: 'sink' as ListenerName,
          protocol: opts.mode ?? 'smtp',
          host: opts.host ?? '127.0.0.1',
          port: opts.port ?? 0,
          implicitTls: opts.implicitTls === true,
        },
        tls: {
          mode: opts.implicitTls ? 'implicit' : creds || opts.brokenTls ? 'starttls' : 'none',
          certStore,
          handshakeTimeoutMs: 5000,
          requestClientCert: opts.requestClientCert === true,
        },
        proxy: { enabled: false, versions: [1, 2], trusted: [], headerTimeoutMs: 30_000 },
        timeouts: { idleMs: 60_000, writeStallMs: 30_000 },
        backpressure: { readHighWaterMark: 1 << 20, writeHighWaterMark: 1 << 20, corkPerTurn: true },
        logProtocol: false,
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
            maxMessageBytes: 50 * 1024 * 1024,
            maxErrors: 0,
            limits: {},
            bareLineEndings: 'reject',
            earlyTalkerDelayMs: 0,
          }),
        onClose: () => {
          open--
        },
        onOpen: (conn) => {
          peak = Math.max(peak, ++open)
          states.set(conn, {
            n: ++count,
            tls: conn.info.tls !== null,
            from: '',
            mailParams: {},
            to: [],
            rcptParams: [],
            body: [],
            user: null,
          })
          conn.submit({ type: 'banner', reply: opts.greeting ?? r(220, `${me} ESMTP ready`) })
        },
        onEvent,
      },
    },
    log,
  )
  return {
    port: running.info.port,
    messages,
    commands,
    connections: () => count,
    peak: () => peak,
    close: () => running.drain(0),
  }
}
