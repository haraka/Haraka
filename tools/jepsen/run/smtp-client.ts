import net from 'node:net'

export type SendOutcome =
  | { readonly type: 'ok'; readonly reply: string }
  /** The server said no, or the session ended before the end-of-data line went out: the message was not accepted. */
  | { readonly type: 'fail'; readonly error: string }
  /** The end-of-data line went out and no reply came: the server may or may not have accepted the message. */
  | { readonly type: 'info'; readonly error: string }

/** The first complete reply in `buffer` (its last line, its code) and what follows it. */
function takeReply(buffer: string): { line: string; code: string; rest: string } | null {
  let from = 0
  for (;;) {
    const eol = buffer.indexOf('\n', from)
    if (eol < 0) return null
    const line = buffer.slice(from, eol).trimEnd()
    if (/^\d{3}(?: |$)/.test(line)) return { line, code: line.slice(0, 3), rest: buffer.slice(eol + 1) }
    from = eol + 1
  }
}

/**
 * One message in one SMTP transaction over a plain socket. A 250 to the end of DATA is the server's promise
 * (RFC 5321 §6.1); anything that stops the exchange after that line was written leaves the outcome unknown.
 */
export function sendMail(
  port: number,
  envelope: { readonly from: string; readonly to: string },
  message: string,
  timeoutMs: number,
): Promise<SendOutcome> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    let buffer = ''
    let step = 0
    let dataEnded = false
    let done = false
    const finish = (outcome: SendOutcome) => {
      if (done) return
      done = true
      socket.destroy()
      resolve(outcome)
    }
    const broke = (why: string) => finish({ type: dataEnded ? 'info' : 'fail', error: why })
    socket.setTimeout(timeoutMs, () => broke(`no reply within ${timeoutMs} ms`))
    socket.on('error', (err) => broke(err.message))
    socket.on('close', () => broke('connection closed'))

    /** What to send once reply `step` is in; the last reply decides the outcome. */
    const after = ['EHLO jepsen.test', `MAIL FROM:<${envelope.from}>`, `RCPT TO:<${envelope.to}>`, 'DATA', undefined]
    const wanted = ['2', '2', '2', '2', '3', '2']
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1')
      for (let r = takeReply(buffer); r && !done; r = takeReply(buffer)) {
        buffer = r.rest
        if (!r.code.startsWith(wanted[step] as string)) return finish({ type: 'fail', error: r.line })
        if (step === 5) return finish({ type: 'ok', reply: r.line })
        const next = after[step]
        step++
        if (next !== undefined) socket.write(`${next}\r\n`)
        else {
          dataEnded = true
          socket.write(`${message}.\r\n`)
        }
      }
    })
  })
}
