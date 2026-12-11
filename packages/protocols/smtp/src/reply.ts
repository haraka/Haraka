import type { Reply } from './protocol.ts'
import type { ReplyDecorations } from './reply-table.ts'

const BREAK = /\r\n|\r|\n/

/** The greeting-time refusal of a connection over a listener's cap (RFC 5321 §3.1: 421 closes). */
export const TOO_MANY_CONNECTIONS = '421 4.7.0 Too many connections, try again later\r\n'

/**
 * The wire form of a reply. Line breaks inside a line become extra lines, so reply text from a plugin cannot inject a
 * reply of its own. `enhanced` adds the RFC 2034 code to every line; it is off before EHLO and for HELO/EHLO replies.
 */
export function formatReply(reply: Reply, enhanced: boolean): string {
  const prefix = enhanced && reply.enhanced ? `${reply.enhanced} ` : ''
  const raw = reply.lines
  // RFC 5321 §4.2: the text is optional, the reply line is not; RFC 4954 §4: a 334 keeps its space
  if (raw.length === 0 && reply.code !== 334) {
    return prefix ? `${reply.code} ${prefix.trimEnd()}\r\n` : `${reply.code}\r\n`
  }
  if (raw.length === 1) {
    const l0 = raw[0] as string
    if (!BREAK.test(l0)) return `${reply.code} ${prefix}${l0}\r\n`
  }
  const lines = raw.length === 0 ? [''] : raw.flatMap((l) => (BREAK.test(l) ? l.split(BREAK) : [l]))
  let out = ''
  const last = lines.length - 1
  for (let i = 0; i <= last; i++) out += `${reply.code}${i === last ? ' ' : '-'}${prefix}${lines[i]}\r\n`
  return out
}

/** v3 `uuid.deny_chars`/`banner_chars`: `[<uuid prefix>@<host>] ` before the text of 4xx/5xx (or banner) lines. */
export function decorate(reply: Reply, uuid: string, host: string, chars: number): Reply {
  if (chars <= 0) return reply
  const tag = `[${chars > 1 ? uuid.slice(0, chars) : uuid}@${host}] `
  return { ...reply, lines: reply.lines.length ? reply.lines.map((l) => tag + l) : [tag.trimEnd()] }
}

export type { ReplyDecorations }
