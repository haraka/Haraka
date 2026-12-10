import net from 'node:net'

/** a tiny LMTP client: sends one message to some recipients, returns the reply line of each */
export async function lmtpSend(
  port: number,
  rcpts: string[],
  data: Buffer | string,
  from = 'sender@example.net',
): Promise<string[]> {
  const socket = net.connect(port, '127.0.0.1')
  let buffer = ''
  const waiters: { resolve: (line: string) => void; reject: (err: Error) => void }[] = []
  let failed: Error | null = null
  const fail = (err: Error) => {
    failed = err
    for (const w of waiters.splice(0)) w.reject(err)
  }
  socket.on('error', fail)
  socket.on('close', () => fail(new Error('connection closed')))
  const lines: string[] = []
  socket.setEncoding('latin1')
  socket.on('data', (chunk: string) => {
    buffer += chunk
    for (let i = buffer.indexOf('\r\n'); i >= 0; i = buffer.indexOf('\r\n')) {
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 2)
      if (/^\d{3}-/.test(line)) continue
      const w = waiters.shift()
      if (w) w.resolve(line)
      else lines.push(line)
    }
  })
  const next = () =>
    new Promise<string>((resolve, reject) => {
      const line = lines.shift()
      if (line !== undefined) resolve(line)
      else if (failed) reject(failed)
      else waiters.push({ resolve, reject })
    })
  const expect = async (prefix: string) => {
    const line = await next()
    if (!line.startsWith(prefix)) throw new Error(`expected ${prefix}, got ${line}`)
    return line
  }
  await expect('220')
  socket.write('LHLO test\r\n')
  await expect('250')
  socket.write(`MAIL FROM:<${from}>\r\n`)
  await expect('250')
  const accepted: string[] = []
  const replies: string[] = []
  for (const rcpt of rcpts) {
    socket.write(`RCPT TO:<${rcpt}>\r\n`)
    const line = await next()
    if (line.startsWith('250')) accepted.push(rcpt)
    else replies.push(line)
  }
  if (!accepted.length) {
    socket.end('QUIT\r\n')
    return replies
  }
  socket.write('DATA\r\n')
  await expect('354')
  const body = Buffer.isBuffer(data) ? data.toString('latin1') : data
  const stuffed = body.replace(/(^|\r\n)\./g, '$1..')
  socket.write(stuffed.endsWith('\r\n') ? `${stuffed}.\r\n` : `${stuffed}\r\n.\r\n`, 'latin1')
  for (let i = 0; i < accepted.length; i++) replies.push(await next())
  socket.end('QUIT\r\n')
  return replies
}
