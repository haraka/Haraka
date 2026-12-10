import net from 'node:net'
import tls from 'node:tls'
import { withMessageId } from './message.ts'
import { count, type RawStats } from './stats.ts'

export interface LoadOptions {
  host: string
  port: number
  /** concurrent sessions */
  conns: number
  /** transactions per session before QUIT; 0 = connect, EHLO, QUIT */
  msgs: number
  /** message size in bytes */
  size: number
  /** MAIL + RCPT + DATA in one write */
  pipe: boolean
  /** seconds */
  duration: number
  /** generator processes */
  procs: number
  starttls: boolean
  smtps: boolean
  /** 0: every message to user@example.com; n: messages cycle through user0@example.com … user<n-1>@example.com */
  rcpts: number
  /** messages to send in all, over every process and session; 0: until `duration` ends */
  total: number
}

let rcptSeq = 0
/** the next recipient, cycling through `rcpts` accounts */
export const nextRcpt = (rcpts: number) => (rcpts > 0 ? `user${rcptSeq++ % rcpts}@example.com` : 'user@example.com')

type Phase = 'banner' | 'ehlo' | 'starttls' | 'mail' | 'rcpt' | 'data' | 'pipe' | 'dot' | 'quit'

/** one SMTP session: EHLO, `msgs` transactions, QUIT. Latency of a transaction is MAIL sent to 250 after the dot. */
/** `limit`: transactions this process may still start, shared by its sessions */
export function runSession(
  opt: LoadOptions,
  msg: Buffer,
  stats: RawStats,
  deadline: number,
  limit?: { left: number },
): Promise<void> {
  return new Promise((resolve) => {
    const t0 = performance.now()
    const raw = net.connect({ host: opt.host, port: opt.port })
    raw.setNoDelay(true)
    let sock: net.Socket = raw
    let buf = ''
    let sent = 0
    let txStart = 0
    let phase: Phase = 'banner'
    let pending = 0
    let ended = false

    const finish = (err: boolean) => {
      if (ended) return
      ended = true
      if (err) stats.errors++
      sock.destroy()
      resolve()
    }
    const write = (s: string | Buffer) => sock.write(s)
    const quit = () => {
      phase = 'quit'
      write('QUIT\r\n')
    }
    const bad = (line: string) => {
      count(stats.badReply, line.slice(0, 60))
      quit()
    }
    const startTx = () => {
      if (sent >= opt.msgs || performance.now() > deadline || (limit && limit.left <= 0)) return quit()
      if (limit) limit.left--
      txStart = performance.now()
      if (opt.pipe) {
        phase = 'pipe'
        pending = 3
        write(`MAIL FROM:<sender@example.net>\r\nRCPT TO:<${nextRcpt(opt.rcpts)}>\r\nDATA\r\n`)
      } else {
        phase = 'mail'
        write('MAIL FROM:<sender@example.net>\r\n')
      }
    }
    const handle = (code: string, line: string): void => {
      switch (phase) {
        case 'banner':
          if (code !== '220') {
            bad(line)
            return
          }
          stats.bannerLat.push(performance.now() - t0)
          phase = 'ehlo'
          write('EHLO loadgen.example.net\r\n')
          return
        case 'ehlo':
          if (code !== '250') {
            bad(line)
            return
          }
          if (opt.starttls && !(sock as tls.TLSSocket).encrypted) {
            phase = 'starttls'
            write('STARTTLS\r\n')
            return
          }
          stats.connLat.push(performance.now() - t0)
          startTx()
          return
        case 'starttls': {
          if (code !== '220') {
            bad(line)
            return
          }
          sock.removeListener('data', onData)
          const upgraded = tls.connect({ socket: sock, rejectUnauthorized: false, servername: 'bench.local' })
          sock = upgraded
          attach(upgraded)
          upgraded.once('secureConnect', () => {
            stats.tlsLat.push(performance.now() - t0)
            phase = 'ehlo'
            write('EHLO loadgen.example.net\r\n')
          })
          return
        }
        case 'mail':
          if (code !== '250') {
            bad(line)
            return
          }
          phase = 'rcpt'
          write(`RCPT TO:<${nextRcpt(opt.rcpts)}>\r\n`)
          return
        case 'rcpt':
          if (code !== '250') {
            bad(line)
            return
          }
          phase = 'data'
          write('DATA\r\n')
          return
        case 'pipe':
          pending--
          if (pending > 0) {
            if (code !== '250') bad(line)
            return
          }
          handleData(code, line)
          return
        case 'data':
          handleData(code, line)
          return
        case 'dot':
          if (code !== '250') {
            bad(line)
            return
          }
          sent++
          stats.msgs++
          stats.bytes += msg.length
          stats.txLat.push(performance.now() - txStart)
          startTx()
          return
        case 'quit':
          stats.sessions++
          stats.sessLat.push(performance.now() - t0)
          ended = true
          // An RST leaves no TIME_WAIT on either side. With a clean close, a one-message-per-session run on macOS
          // (16k ephemeral ports, 2 × 15 s MSL) runs out of ports at about 550 sessions/s and then measures SYN retries.
          sock.removeAllListeners('close')
          raw.resetAndDestroy()
          resolve()
      }
    }
    const handleData = (code: string, line: string) => {
      if (code !== '354') {
        bad(line)
        return
      }
      phase = 'dot'
      for (const part of withMessageId(msg)) write(part)
      write('.\r\n')
    }
    function onData(d: Buffer) {
      buf += d.toString('latin1')
      for (let idx = buf.indexOf('\n'); idx !== -1; idx = buf.indexOf('\n')) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        if (line[3] === '-') continue
        handle(line.slice(0, 3), line)
      }
    }
    function attach(s: net.Socket) {
      s.on('data', onData)
      s.on('error', (e: NodeJS.ErrnoException) => {
        count(stats.errText, e.code ?? e.message)
        finish(true)
      })
      s.on('close', () => finish(phase !== 'quit'))
    }
    if (opt.smtps) sock = tls.connect({ socket: sock, rejectUnauthorized: false })
    attach(sock)
  })
}
