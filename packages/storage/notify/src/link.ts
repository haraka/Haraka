import type net from 'node:net'
import { StringDecoder } from 'node:string_decoder'

export const ignore = (): void => undefined

export interface RetryOptions {
  /** first reconnect delay; doubles up to `maxDelayMs` (defaults 50 and 5000) */
  readonly minDelayMs?: number
  readonly maxDelayMs?: number
}

export interface Link {
  /** the connected socket, or null while (re)connecting */
  socket(): net.Socket | null
  close(): void
}

/**
 * Keeps one connection up: reconnects with exponential backoff and jitter until `close()`. `open` runs on each
 * connect and returns that connection's data handler.
 */
export function keepConnected(
  connect: () => net.Socket,
  open: (socket: net.Socket) => (chunk: Buffer) => void,
  retry: RetryOptions = {},
): Link {
  const min = retry.minDelayMs ?? 50
  const max = retry.maxDelayMs ?? 5000
  let delay = min
  let current: net.Socket | null = null
  let last: net.Socket | undefined
  let timer: NodeJS.Timeout | undefined
  let closed = false
  const attempt = () => {
    const socket = connect()
    last = socket
    socket.on('connect', () => {
      delay = min
      current = socket
      socket.on('data', open(socket))
    })
    // 'close' follows every error and does the retry
    socket.on('error', ignore)
    socket.on('close', () => {
      current = null
      if (closed) return
      timer = setTimeout(attempt, delay * (0.5 + Math.random() / 2))
      delay = Math.min(delay * 2, max)
    })
  }
  attempt()
  return {
    socket: () => current,
    close() {
      closed = true
      clearTimeout(timer)
      last?.destroy()
    },
  }
}

const DEFAULT_MAX_LINE = 256 * 1024

/** Splits a byte stream into newline-terminated UTF-8 lines; throws if a line exceeds `maxChars`. */
export function lineSplitter(onLine: (line: string) => void, maxChars = DEFAULT_MAX_LINE): (chunk: Buffer) => void {
  const decoder = new StringDecoder('utf8')
  let rest = ''
  return (chunk) => {
    const lines = (rest + decoder.write(chunk)).split('\n')
    rest = lines.pop() as string
    if (rest.length > maxChars) throw new Error(`ipc line too long (> ${maxChars})`)
    for (const line of lines) {
      if (line.length > maxChars) throw new Error(`ipc line too long (> ${maxChars})`)
      if (line) onLine(line)
    }
  }
}

/** Writes to `live()`, or queues while it is null (oldest dropped beyond `limit`) until `flush` on reconnect. */
export function createOutbox(live: () => net.Socket | null | undefined, limit: number) {
  const queue: string[] = []
  return {
    send(data: string) {
      const socket = live()
      if (socket) {
        socket.write(data)
        return
      }
      queue.push(data)
      if (queue.length > limit) queue.shift()
    },
    flush(socket: net.Socket) {
      for (const data of queue.splice(0)) socket.write(data)
    },
    get size() {
      return queue.length
    },
  }
}
