export type LogFormat = 'text' | 'json' | 'logfmt' | 'unparsed'

export interface LogIds {
  conn: string
  txn?: number
  queue?: string
}

export interface ParsedLine {
  raw: string
  format: LogFormat
  level?: string
  ids?: LogIds
  scope?: string
}

/** ProcessScope (core/log.ts): the markers for lines outside any session, 00 §3.2.14 item 7 */
export const defaultScopes = /^(boot|config|shutdown|supervisor|admin|worker:\d+|store:\d+)$/

// v3 text format, optionally behind a timestamp: [LEVEL] [<conn uuid>.<txn n>] [origin] message
const textRe = /^(?:\S+ )?\[([A-Z]+)\] \[([^\]]*)\] (?:\[[^\]]*\] ?)?/
const logfmtRe = /(\w+)=("(?:[^"\\]|\\.)*"|\S*)/g

/** `<conn>`, `<conn>.<txn n>` or the outbound `<conn>.<txn n>.<k>` */
export function parseIdSlot(slot: string): LogIds | undefined {
  if (!slot || slot === '-') return undefined
  const [conn, txn, k] = slot.split('.')
  if (!conn) return undefined
  const ids: LogIds = { conn }
  if (txn !== undefined) ids.txn = Number(txn)
  if (k !== undefined) ids.queue = slot
  return ids
}

function fromFields(fields: Record<string, unknown>, scopes: RegExp): Omit<ParsedLine, 'raw' | 'format'> {
  const str = (v: unknown) => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined)
  const out: Omit<ParsedLine, 'raw' | 'format'> = {}
  const level = str(fields.level)
  if (level) out.level = level.toUpperCase()
  const scope = str(fields.scope)
  if (scope && scopes.test(scope)) out.scope = scope
  const txn = str(fields.txn_id)
  const queue = str(fields.queue_id)
  // txn_id is `<conn>.<n>` and queue_id `<conn>.<n>.<k>`, so either names the connection when conn_id is absent
  const conn = str(fields.conn_id) ?? (txn?.includes('.') ? txn : queue)?.split('.')[0]
  if (conn) {
    const ids: LogIds = { conn }
    if (txn) ids.txn = Number(txn.includes('.') ? txn.slice(txn.lastIndexOf('.') + 1) : txn)
    if (queue) ids.queue = queue
    out.ids = ids
  }
  return out
}

export function parseLogLine(raw: string, scopes = defaultScopes): ParsedLine {
  const line = raw.trimEnd()
  if (line.startsWith('{')) {
    try {
      return { raw, format: 'json', ...fromFields(JSON.parse(line) as Record<string, unknown>, scopes) }
    } catch {
      return { raw, format: 'unparsed' }
    }
  }
  const text = line.match(textRe)
  if (text) {
    const slot = text[2] as string
    const parsed: ParsedLine = { raw, format: 'text', level: text[1] as string }
    if (scopes.test(slot)) parsed.scope = slot
    else {
      const ids = parseIdSlot(slot)
      if (ids) parsed.ids = ids
    }
    return parsed
  }
  if (/^\w+=/.test(line)) {
    const fields: Record<string, unknown> = {}
    for (const m of line.matchAll(logfmtRe)) {
      const value = m[2] as string
      fields[m[1] as string] = value.startsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, '$1') : value
    }
    return { raw, format: 'logfmt', ...fromFields(fields, scopes) }
  }
  return { raw, format: 'unparsed' }
}
