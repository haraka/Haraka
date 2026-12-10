import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import tls from 'node:tls'

const fixtures = path.join(import.meta.dirname, '..', 'fixtures', 'tls')
export const tlsOptions = {
  key: fs.readFileSync(path.join(fixtures, 'key.pem')),
  cert: fs.readFileSync(path.join(fixtures, 'cert.pem')),
}

export interface FakeSmtpOptions {
  /** the command whose reply is a 550 (or `banner`/`dot` for those replies) */
  reject?: 'banner' | 'ehlo' | 'starttls' | 'mail' | 'rcpt' | 'data' | 'dot'
  /** close the socket instead of answering this command */
  hangUpOn?: string
  /** implicit TLS (SMTPS) */
  smtps?: boolean
  port?: number
}

/** a loopback SMTP server that accepts everything, for driving clients without a real MTA */
export function fakeSmtp(opt: FakeSmtpOptions = {}): Promise<{ server: net.Server; port: number; messages: number }> {
  const state = { messages: 0 }
  const onConnection = (socket: net.Socket) => {
    let sock = socket
    let buf = ''
    let inData = false
    const reply = (cmd: string, ok: string) => sock.write(opt.reject === cmd ? '550 5.7.1 rejected\r\n' : ok)
    const onData = (d: Buffer) => {
      buf += d.toString('latin1')
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n')
          if (end < 0) return
          buf = buf.slice(end + 5)
          inData = false
          state.messages++
          reply('dot', '250 2.0.0 queued\r\n')
          continue
        }
        const nl = buf.indexOf('\r\n')
        if (nl < 0) return
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 2)
        const verb = (line.split(' ')[0] as string).toUpperCase()
        if (opt.hangUpOn === verb) return void sock.destroy()
        if (verb === 'EHLO') reply('ehlo', '250-fake.local\r\n250-PIPELINING\r\n250 STARTTLS\r\n')
        else if (verb === 'MAIL') reply('mail', '250 2.1.0 ok\r\n')
        else if (verb === 'RCPT') reply('rcpt', '250 2.1.5 ok\r\n')
        else if (verb === 'DATA') {
          if (opt.reject === 'data') sock.write('554 5.5.1 no data\r\n')
          else {
            inData = true
            sock.write('354 go ahead\r\n')
          }
        } else if (verb === 'QUIT') {
          sock.end('221 2.0.0 bye\r\n')
          return
        } else if (verb === 'STARTTLS') {
          if (opt.reject === 'starttls') {
            sock.write('454 4.7.0 no tls\r\n')
            continue
          }
          sock.write('220 2.0.0 go\r\n')
          sock.removeListener('data', onData)
          sock = new tls.TLSSocket(sock, { isServer: true, ...tlsOptions })
          sock.on('data', onData)
          sock.on('error', () => {})
        } else sock.write('502 5.5.2 unknown\r\n')
      }
    }
    sock.on('data', onData)
    sock.on('error', () => {})
    sock.write(opt.reject === 'banner' ? '554 go away\r\n' : '220 fake.local ESMTP\r\n')
  }
  const server = opt.smtps ? tls.createServer(tlsOptions, onConnection) : net.createServer(onConnection)
  return new Promise((resolve) => {
    server.listen(opt.port ?? 0, '127.0.0.1', () => {
      const result = { server, port: (server.address() as net.AddressInfo).port, messages: 0 }
      Object.defineProperty(result, 'messages', { get: () => state.messages })
      resolve(result)
    })
  })
}

/** CLI mode for spawning: `node fake-smtp.ts <port>`; writes perfstats samples to $PERFSTATS_DIR every 100 ms */
if (import.meta.main) {
  const { server } = await fakeSmtp({ port: Number(process.argv[2]) })
  const dir = process.env.PERFSTATS_DIR
  if (dir) {
    const file = path.join(dir, `stats-${process.pid}.jsonl`)
    let last = process.cpuUsage()
    setInterval(() => {
      const cpu = process.cpuUsage(last)
      last = process.cpuUsage()
      const rss = process.memoryUsage().rss
      const rec = {
        t: Date.now(),
        pid: process.pid,
        user_ms: cpu.user / 1000,
        sys_ms: cpu.system / 1000,
        rss,
        eld_p99_ms: 10.5,
      }
      fs.appendFileSync(file, `${JSON.stringify(rec)}\n`)
    }, 100)
  }
  process.on('SIGTERM', () => {
    server.close()
    process.exit(0)
  })
}
