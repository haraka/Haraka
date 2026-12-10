import type { Pop3Reply } from './ast.ts'

const CR = 0x0d
const LF = 0x0a
const DOT = 0x2e
const CRLF = Uint8Array.of(CR, LF)
const DOT_BYTE = Uint8Array.of(DOT)
const TERMINATOR = Buffer.from('.\r\n')

/** `+OK text` / `-ERR [CODE] text` (RFC 2449 §8: the code follows the status indicator in brackets). */
export function replyLine(reply: Pop3Reply): string {
  const status = reply.ok ? '+OK' : '-ERR'
  const code = reply.code ? ` [${reply.code}]` : ''
  return reply.text ? `${status}${code} ${reply.text}` : `${status}${code}`
}

export function encodeReply(reply: Pop3Reply): Uint8Array {
  return Buffer.from(`${replyLine(reply)}\r\n`)
}

/** A multi-line response from server-built lines (CAPA, LIST, UIDL): each line dot-stuffed, then the terminator. */
export function encodeMultiline(reply: Pop3Reply, lines: readonly string[]): Uint8Array {
  const body = lines.map((l) => `${l.startsWith('.') ? '.' : ''}${l}\r\n`).join('')
  return Buffer.from(`${replyLine(reply)}\r\n${body}.\r\n`)
}

/** RFC 5034 §4: `+ ` and the base64 challenge; an empty challenge is a bare `+ `. */
export function encodeChallenge(data: Uint8Array): Uint8Array {
  return Buffer.from(`+ ${Buffer.from(data).toString('base64')}\r\n`)
}

/**
 * RFC 1939 §3 multi-line body: a line starting with `.` gets one more, bare LF becomes CRLF, a missing final line end is
 * added, then the `.` terminator. The CRLF form matters: a client finds the terminator only as `CRLF . CRLF`.
 */
export function dotStuff(): TransformStream<Uint8Array, Uint8Array> {
  let lineStart = true
  let prevCR = false
  return new TransformStream({
    transform(chunk, controller) {
      const parts: Uint8Array[] = []
      let i = 0
      while (i < chunk.length) {
        if (lineStart && chunk[i] === DOT) parts.push(DOT_BYTE)
        lineStart = false
        const nl = chunk.indexOf(LF, i)
        if (nl < 0) {
          parts.push(chunk.subarray(i))
          prevCR = chunk[chunk.length - 1] === CR
          break
        }
        const crBefore = nl > i ? chunk[nl - 1] === CR : prevCR
        if (crBefore) parts.push(chunk.subarray(i, nl + 1))
        else parts.push(chunk.subarray(i, nl), CRLF)
        prevCR = false
        lineStart = true
        i = nl + 1
      }
      if (parts.length) controller.enqueue(parts.length === 1 ? (parts[0] as Uint8Array) : Buffer.concat(parts))
    },
    flush(controller) {
      if (!lineStart) controller.enqueue(prevCR ? Uint8Array.of(LF) : CRLF)
      controller.enqueue(TERMINATOR)
    },
  })
}

/**
 * RFC 1939 TOP: the header, the blank line, then `lines` lines of the body. Stops reading the source once they are
 * through. A message without a blank line is all header.
 */
export function topLines(lines: number): TransformStream<Uint8Array, Uint8Array> {
  let inBody = false
  let left = lines
  /** Bytes of the current line seen in earlier chunks. */
  let carried = 0
  let carriedCR = false
  return new TransformStream({
    transform(chunk, controller) {
      let i = 0
      while (i < chunk.length) {
        const nl = chunk.indexOf(LF, i)
        if (nl < 0) {
          carried += chunk.length - i
          carriedCR = chunk[chunk.length - 1] === CR
          break
        }
        const length = carried + nl - i
        const empty = length === 0 || (length === 1 && (nl > i ? chunk[nl - 1] === CR : carriedCR))
        carried = 0
        carriedCR = false
        i = nl + 1
        if (inBody) left--
        else if (empty) inBody = true
        if (inBody && left <= 0) {
          controller.enqueue(chunk.subarray(0, i))
          controller.terminate()
          return
        }
      }
      controller.enqueue(chunk)
    },
  })
}
