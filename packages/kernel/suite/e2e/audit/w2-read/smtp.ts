import net from 'node:net'

/** One message into an SMTP listener (plain text, no TLS): the least a test needs to deliver mail to the suite. */
export async function smtpDeliver(
  port: number,
  m: { from: string; to: string; subject: string; body: string; extraHeaders?: string[] },
): Promise<void> {
  const socket = net.connect(port, '127.0.0.1')
  let buffer = ''
  const waiting: ((line: string) => void)[] = []
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    buffer += chunk
    for (;;) {
      const end = buffer.indexOf('\r\n')
      if (end === -1) return
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      // a multi-line reply ends with `NNN text`, the others are `NNN-text`
      if (/^\d{3} /.test(line)) waiting.shift()?.(line)
    }
  })
  const reply = () => new Promise<string>((resolve) => waiting.push(resolve))
  const expect = async (code: string): Promise<void> => {
    const line = await reply()
    if (!line.startsWith(code)) throw new Error(`SMTP: wanted ${code}, got ${line}`)
  }
  const send = (line: string) => socket.write(`${line}\r\n`)
  try {
    await expect('220')
    send('EHLO tests.example')
    await expect('250')
    send(`MAIL FROM:<${m.from}>`)
    await expect('250')
    send(`RCPT TO:<${m.to}>`)
    await expect('250')
    send('DATA')
    await expect('354')
    const headers = [
      `From: <${m.from}>`,
      `To: <${m.to}>`,
      `Subject: ${m.subject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <${Math.random().toString(36).slice(2)}@tests.example>`,
      ...(m.extraHeaders ?? []),
    ]
    send(`${headers.join('\r\n')}\r\n\r\n${m.body}\r\n.`)
    await expect('250')
    send('QUIT')
  } finally {
    socket.end()
  }
}

export interface Queued {
  from: string
  to: string[]
  raw: string
}

export const queued = async (url: string): Promise<Queued[]> => (await (await fetch(url)).json()) as Queued[]

export interface MailSuiteEnv {
  base: string
  smtp: number
  queue: string
}

export const mailSuite = (kind: 'SEND' | 'DROP'): MailSuiteEnv =>
  JSON.parse(process.env[`W2_MAIL_${kind}`] as string) as MailSuiteEnv
