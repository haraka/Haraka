import net from 'node:net'
import { bounded } from '@haraka/testing'

/** A reply slower than this is a hung server: the wait fails with what it was waiting for. */
const REPLY_TIMEOUT_MS = 30_000

/**
 * A raw IMAP client for scripted sessions: `run(cmd)` sends one tagged command (literals as `{n+}` or
 * synchronising) and resolves with every response line up to and including the tagged one, literals inline.
 */
export class RawImap {
  socket: net.Socket
  #buf = Buffer.alloc(0)
  #lines: string[] = []
  #wake: (() => void) | null = null
  #tag = 0
  #gone = false
  greeting: Promise<string>
  /** resolves with null once the connection is gone */
  closed: Promise<null>

  constructor(port: number, host = '127.0.0.1') {
    this.socket = net.connect(port, host)
    this.socket.on('data', (chunk: Buffer) => {
      this.#buf = Buffer.concat([this.#buf, chunk])
      this.#parse()
    })
    this.socket.on('error', () => {})
    this.closed = new Promise((resolve) =>
      this.socket.once('close', () => {
        this.#gone = true
        this.#wake?.()
        resolve(null)
      }),
    )
    this.greeting = this.#line('the greeting')
    // a client that never reads the greeting must not turn its failure into an unhandled rejection
    this.greeting.catch(() => {})
  }

  /** splits into lines; a line ending in {n} carries the next n bytes with it */
  #parse(): void {
    for (;;) {
      const eol = this.#buf.indexOf('\r\n')
      if (eol < 0) return
      let line = this.#buf.subarray(0, eol).toString('latin1')
      let used = eol + 2
      for (let m = line.match(/\{(\d+)\}$/); m; m = line.match(/\{(\d+)\}$/)) {
        const n = Number(m[1])
        if (this.#buf.length < used + n) return
        line += `\r\n${this.#buf.subarray(used, used + n).toString('latin1')}`
        used += n
        const next = this.#buf.indexOf('\r\n', used)
        if (next < 0) return
        line += this.#buf.subarray(used, next).toString('latin1')
        used = next + 2
      }
      this.#buf = this.#buf.subarray(used)
      this.#lines.push(line)
      this.#wake?.()
    }
  }

  async #line(what: string): Promise<string> {
    while (!this.#lines.length) {
      if (this.#gone) throw new Error(`connection closed while waiting for ${what}`)
      await bounded(
        new Promise<void>((resolve) => {
          this.#wake = () => {
            this.#wake = null
            resolve()
          }
        }),
        what,
        REPLY_TIMEOUT_MS,
      )
    }
    return this.#lines.shift() as string
  }

  /** lines that arrived without a command (IDLE pushes, notifications) */
  drain(): string[] {
    return this.#lines.splice(0)
  }

  async run(command: string, literal?: string | Buffer): Promise<string[]> {
    const tag = `T${++this.#tag}`
    const out: string[] = []
    if (literal === undefined) {
      this.socket.write(`${tag} ${command}\r\n`)
    } else {
      const bytes = Buffer.isBuffer(literal) ? literal : Buffer.from(literal, 'latin1')
      this.socket.write(`${tag} ${command} {${bytes.length}}\r\n`)
      for (;;) {
        const line = await this.#line(`the continuation for ${tag} ${command}`)
        if (line.startsWith('+')) break
        out.push(line)
        if (line.startsWith(`${tag} `)) return out
      }
      this.socket.write(Buffer.concat([bytes, Buffer.from('\r\n')]))
    }
    for (;;) {
      const line = await this.#line(`the reply to ${tag} ${command}`)
      out.push(line)
      if (line.startsWith(`${tag} `)) return out
    }
  }

  /** writes all commands in one chunk (LITERAL+ for literals) and collects the lines up to the last tagged reply */
  async pipeline(commands: { command: string; literal?: string }[]): Promise<string[]> {
    const tags = commands.map(() => `T${++this.#tag}`)
    let text = ''
    for (const [i, c] of commands.entries()) {
      const tag = tags[i] as string
      text +=
        c.literal === undefined
          ? `${tag} ${c.command}\r\n`
          : `${tag} ${c.command} {${Buffer.byteLength(c.literal, 'latin1')}+}\r\n${c.literal}\r\n`
    }
    this.socket.write(Buffer.from(text, 'latin1'))
    const out: string[] = []
    const pending = new Set(tags)
    while (pending.size) {
      const line = await this.#line(`the replies to ${[...pending].join(' ')}`)
      out.push(line)
      pending.delete(line.split(' ')[0] as string)
    }
    return out
  }

  /** waits up to ms for any unsolicited line */
  async waitLine(ms: number): Promise<string | null> {
    if (this.#lines.length) return this.#lines.shift() as string
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#wake = null
        resolve(null)
      }, ms)
      this.#wake = () => {
        this.#wake = null
        clearTimeout(timer)
        resolve(this.#lines.shift() ?? null)
      }
    })
  }

  close(): void {
    this.socket.destroy()
  }
}
