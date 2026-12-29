import net from 'node:net'
import { waitFor } from '@haraka/testing'
import type { InjectedConnection, Server } from 'haraka'

/**
 * Sends each chunk once the reply to the one before has arrived, and returns everything received. For octets that are
 * not valid UTF-8, which no client here can write.
 */
export async function rawExchange(
  port: number,
  steps: readonly (readonly [bytes: Buffer, reply: RegExp])[],
  encoding: 'utf8' | 'latin1' = 'utf8',
): Promise<string> {
  const socket = net.connect(port, '127.0.0.1')
  let received = ''
  socket.setEncoding(encoding)
  socket.on('data', (d: string) => {
    received += d
  })
  try {
    await new Promise<void>((resolve) => socket.once('connect', resolve))
    for (const [bytes, reply] of steps) {
      socket.write(bytes)
      await waitFor(() => reply.test(received), `a reply matching ${reply}`).catch((err: Error) => {
        throw new Error(`${err.message}; received: ${received}`)
      })
    }
    return received
  } finally {
    socket.destroy()
  }
}

/** A line-oriented raw TCP client: send lines, read replies. UTF-8 both ways. */
export class Dialog {
  readonly #socket: net.Socket | null
  readonly #conn: InjectedConnection | null
  #buffer = ''
  readonly #waiters: (() => void)[] = []
  #closed = false
  /** Everything received, for failure messages. */
  readonly transcript: string[] = []

  private constructor(socket: net.Socket | null, conn: InjectedConnection | null = null) {
    this.#socket = socket
    this.#conn = conn
    if (socket === null) return
    socket.setEncoding('utf8')
    socket.on('data', (d: string) => {
      this.#buffer += d
      this.#wake()
    })
    socket.on('close', () => {
      this.#closed = true
      this.#wake()
    })
    socket.on('error', () => socket.destroy())
  }

  /** A connection of the server's in-memory test seam, so the session sees `ip` as its client (SPF needs a public one). */
  static inject(server: Server, listener: string, ip: string): Dialog {
    return new Dialog(null, server.inject(listener, { ip, port: 40000 }))
  }

  /** Reads what an injected connection wrote since the last read. */
  async #pull(): Promise<void> {
    const bytes = await (this.#conn as InjectedConnection).read()
    this.#buffer += Buffer.from(bytes).toString('utf8')
  }

  static async connect(port: number): Promise<Dialog> {
    const socket = net.connect(port, '127.0.0.1')
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    return new Dialog(socket)
  }

  #wake(): void {
    for (const w of this.#waiters.splice(0)) w()
  }

  /** The next line (without CRLF), or null when the peer closed. */
  async line(timeoutMs = 10_000): Promise<string | null> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const i = this.#buffer.indexOf('\n')
      if (i >= 0) {
        const line = this.#buffer.slice(0, i).replace(/\r$/, '')
        this.#buffer = this.#buffer.slice(i + 1)
        this.transcript.push(`S: ${line}`)
        return line
      }
      if (this.#conn !== null) {
        await this.#pull()
        if (!this.#buffer.includes('\n')) return null
        continue
      }
      if (this.#closed) return null
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`timeout waiting for a line; transcript:\n${this.transcript.join('\n')}`)
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left)
        this.#waiters.push(() => {
          clearTimeout(t)
          resolve()
        })
      })
    }
  }

  async write(text: string): Promise<void> {
    this.transcript.push(`C: ${text.replace(/\r\n$/, '')}`)
    if (this.#conn !== null) {
      this.#conn.write(text)
      return
    }
    await new Promise<void>((resolve) => (this.#socket as net.Socket).write(text, 'utf8', () => resolve()))
  }

  /** Lines up to and including the first one `last` accepts. */
  async until(last: (line: string) => boolean): Promise<string[]> {
    const lines: string[] = []
    for (;;) {
      const l = await this.line()
      if (l === null) return lines
      lines.push(l)
      if (last(l)) return lines
    }
  }

  close(): void {
    this.#socket?.destroy()
    void this.#conn?.end()
  }
}

export interface SmtpReply {
  readonly code: number
  readonly lines: readonly string[]
  readonly text: string
}

/** SMTP: a reply is complete at the first line `ddd text` (no hyphen). */
export class SmtpClient {
  readonly d: Dialog
  private constructor(d: Dialog) {
    this.d = d
  }

  static async connect(port: number): Promise<SmtpClient> {
    const c = new SmtpClient(await Dialog.connect(port))
    await c.reply()
    return c
  }

  /** A client whose session sees `ip` as the remote address. */
  static async injected(server: Server, listener: string, ip: string): Promise<SmtpClient> {
    const c = new SmtpClient(Dialog.inject(server, listener, ip))
    await c.reply()
    return c
  }

  async reply(): Promise<SmtpReply> {
    const lines = await this.d.until((l) => /^\d{3}(?: |$)/.test(l))
    return { code: Number(lines.at(-1)?.slice(0, 3) ?? 0), lines, text: lines.join('\n') }
  }

  async cmd(line: string): Promise<SmtpReply> {
    await this.d.write(`${line}\r\n`)
    return this.reply()
  }

  async ehlo(name = 'client.test'): Promise<SmtpReply> {
    return this.cmd(`EHLO ${name}`)
  }

  /** Sends the message after DATA; returns the final reply. */
  async data(message: string): Promise<SmtpReply> {
    const go = await this.cmd('DATA')
    if (go.code !== 354) return go
    await this.d.write(`${message.replaceAll(/^\./gm, '..').replaceAll(/\r?\n/g, '\r\n')}\r\n.\r\n`)
    return this.reply()
  }

  close(): void {
    this.d.close()
  }
}

/** IMAP: tagged commands; returns every line up to the tagged reply. */
export class ImapClient {
  readonly d: Dialog
  #n = 0
  private constructor(d: Dialog) {
    this.d = d
  }

  static async connect(port: number): Promise<ImapClient> {
    const c = new ImapClient(await Dialog.connect(port))
    await c.d.line()
    return c
  }

  /** Lines of the answer, the tagged status line last. */
  async cmd(line: string): Promise<string[]> {
    const tag = `a${++this.#n}`
    await this.d.write(`${tag} ${line}\r\n`)
    return this.d.until((l) => l.startsWith(`${tag} `))
  }

  close(): void {
    this.d.close()
  }
}

/** POP3: single-line replies; `multi` reads on to the lone dot. */
export class Pop3Client {
  readonly d: Dialog
  private constructor(d: Dialog) {
    this.d = d
  }

  static async connect(port: number): Promise<Pop3Client> {
    const c = new Pop3Client(await Dialog.connect(port))
    await c.d.line()
    return c
  }

  async cmd(line: string, multi = false): Promise<string[]> {
    await this.d.write(`${line}\r\n`)
    const first = await this.d.line()
    if (first === null || !multi || !first.startsWith('+OK')) return first === null ? [] : [first]
    return [first, ...(await this.d.until((l) => l === '.'))]
  }

  close(): void {
    this.d.close()
  }
}

export const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64')
export const plain = (user: string, pass: string): string => b64(`\0${user}\0${pass}`)

/** ManageSieve (RFC 5804): quoted strings and `{n+}` literals; replies end at OK/NO/BYE. */
export class SieveClient {
  readonly d: Dialog
  private constructor(d: Dialog) {
    this.d = d
  }

  static async connect(port: number): Promise<SieveClient> {
    const c = new SieveClient(await Dialog.connect(port))
    await c.reply()
    return c
  }

  async reply(): Promise<string[]> {
    return this.d.until((l) => /^(OK|NO|BYE)\b/.test(l))
  }

  async cmd(line: string): Promise<string[]> {
    await this.d.write(`${line}\r\n`)
    return this.reply()
  }

  async login(user: string, pass: string): Promise<string> {
    return (await this.cmd(`AUTHENTICATE "PLAIN" "${plain(user, pass)}"`)).at(-1) ?? ''
  }

  async putScript(name: string, script: string): Promise<string> {
    const bytes = Buffer.byteLength(script, 'utf8')
    await this.d.write(`PUTSCRIPT "${name}" {${bytes}+}\r\n${script}\r\n`)
    return (await this.reply()).at(-1) ?? ''
  }

  close(): void {
    this.d.close()
  }
}
