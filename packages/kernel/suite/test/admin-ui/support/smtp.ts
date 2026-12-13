import net from 'node:net'
import { bounded } from '@haraka/testing'

export interface Mail {
  readonly port: number
  readonly from: string
  readonly to: readonly string[]
  readonly subject?: string
  /** AUTH PLAIN first (submission). */
  readonly auth?: { readonly username: string; readonly password: string }
  /** The whole DATA payload, ending in the closing `.`; default: one line of text from `<from>`. */
  readonly data?: string
}

/** One message over a plain SMTP connection; resolves with the final reply to DATA (or the first failure). */
export async function sendMail(m: Mail): Promise<string> {
  const socket = net.connect(m.port, '127.0.0.1')
  let buf = ''
  const waiters: ((line: string) => void)[] = []
  socket.setEncoding('utf8')
  socket.on('data', (d: string) => {
    buf += d
    for (;;) {
      const lines = buf.split('\r\n')
      const end = lines.findIndex((l) => /^\d{3} /.test(l))
      if (end < 0 || waiters.length === 0) return
      const reply = lines.slice(0, end + 1).join('\n')
      buf = lines.slice(end + 1).join('\r\n')
      waiters.shift()?.(reply)
    }
  })
  const reply = () => bounded(new Promise<string>((resolve) => waiters.push(resolve)), 'an SMTP reply')
  const send = async (line: string, ok: RegExp) => {
    const r = reply()
    socket.write(`${line}\r\n`)
    const text = await r
    if (!ok.test(text)) throw new Error(`${line.split(' ')[0]}: ${text}`)
    return text
  }
  try {
    const banner = await reply()
    if (!banner.startsWith('220')) throw new Error(banner)
    await send('EHLO client.test', /^250/)
    if (m.auth) {
      const token = Buffer.from(`\0${m.auth.username}\0${m.auth.password}`).toString('base64')
      await send(`AUTH PLAIN ${token}`, /^235/)
    }
    await send(`MAIL FROM:<${m.from}>`, /^250/)
    for (const to of m.to) await send(`RCPT TO:<${to}>`, /^250/)
    await send('DATA', /^354/)
    return await send(
      m.data ??
        `From: <${m.from}>\r\nTo: ${m.to.map((t) => `<${t}>`).join(', ')}\r\nSubject: ${m.subject ?? 'test'}\r\nMessage-ID: <${Date.now()}.${Math.random()}@client.test>\r\n\r\nHello.\r\n.`,
      /^250/,
    )
  } finally {
    socket.end('QUIT\r\n')
  }
}
