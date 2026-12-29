import net from 'node:net'

export interface TestMxOptions {
  /** Offer SMTPUTF8 in EHLO (default false). */
  readonly smtputf8?: boolean
  /** Offer 8BITMIME in EHLO (default true). */
  readonly eightBitMime?: boolean
  /** Offer DSN in EHLO (default false). */
  readonly dsn?: boolean
  /** Reply to RCPT TO; default `250 OK`. */
  readonly onRcpt?: (line: string) => string | undefined
}

export interface TestMx {
  readonly port: number
  /** Every command line the client sent, in order, as sent (UTF-8 decoded). */
  readonly commands: string[]
  /** The messages received (the DATA payload). */
  readonly messages: string[]
  close(): Promise<void>
}

/** A tiny SMTP receiver that records what a sending MTA says to it. Plain text, no STARTTLS, no pipelining. */
export async function startTestMx(opts: TestMxOptions = {}): Promise<TestMx> {
  const commands: string[] = []
  const messages: string[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setEncoding('utf8')
    let buffer = ''
    let data: string[] | null = null
    const say = (text: string) => socket.write(`${text}\r\n`)
    say('220 mx.test ESMTP')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      for (;;) {
        const i = buffer.indexOf('\r\n')
        if (i < 0) return
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 2)
        if (data !== null) {
          if (line === '.') {
            messages.push(data.join('\r\n'))
            data = null
            say('250 2.0.0 queued')
          } else data.push(line)
          continue
        }
        commands.push(line)
        const verb = line.split(' ')[0]?.toUpperCase()
        if (verb === 'EHLO') {
          say('250-mx.test')
          if (opts.smtputf8) say('250-SMTPUTF8')
          if (opts.eightBitMime !== false) say('250-8BITMIME')
          if (opts.dsn) say('250-DSN')
          say('250 ENHANCEDSTATUSCODES')
        } else if (verb === 'HELO') say('250 mx.test')
        else if (verb === 'RCPT') say(opts.onRcpt?.(line) ?? '250 2.1.5 OK')
        else if (verb === 'DATA') {
          data = []
          say('354 go')
        } else if (verb === 'QUIT') {
          say('221 bye')
          socket.end()
        } else say('250 2.0.0 OK')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as net.AddressInfo).port,
    commands,
    messages,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
