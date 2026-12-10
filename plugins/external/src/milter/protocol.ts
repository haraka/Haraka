/**
 * The Sendmail milter protocol, version 6, as Postfix speaks it as the MTA. Sources: Postfix MILTER_README, the
 * libmilter API documentation (smfi_* pages), and the BSD-licensed emersion/go-milter constants. Every packet is a
 * 32-bit big-endian length (command byte included), one command byte, then the data.
 */

import { unmapIpv4 } from '@haraka/core/public-net'

export const MILTER_VERSION = 6

/** MTA → milter commands (SMFIC_*). */
export const Command = {
  abort: 'A',
  body: 'B',
  connect: 'C',
  macro: 'D',
  bodyEnd: 'E',
  helo: 'H',
  quitNewConnection: 'K',
  header: 'L',
  mail: 'M',
  endOfHeaders: 'N',
  optionNegotiation: 'O',
  quit: 'Q',
  rcpt: 'R',
  data: 'T',
  unknown: 'U',
} as const
export type CommandCode = (typeof Command)[keyof typeof Command]

/** Milter → MTA replies and end-of-message modifications (SMFIR_*). */
export const Response = {
  addRcpt: '+',
  delRcpt: '-',
  addRcptPar: '2',
  accept: 'a',
  replaceBody: 'b',
  continue: 'c',
  discard: 'd',
  changeFrom: 'e',
  connectionFail: 'f',
  addHeader: 'h',
  insertHeader: 'i',
  setSymList: 'l',
  changeHeader: 'm',
  progress: 'p',
  quarantine: 'q',
  reject: 'r',
  skip: 's',
  tempfail: 't',
  replyCode: 'y',
  optionNegotiation: 'O',
} as const

/** SMFIF_*: what the MTA lets a milter change at end of message. */
export const Action = {
  addHeaders: 0x01,
  changeBody: 0x02,
  addRcpt: 0x04,
  delRcpt: 0x08,
  changeHeaders: 0x10,
  quarantine: 0x20,
  changeFrom: 0x40,
  addRcptPar: 0x80,
  setSymList: 0x100,
} as const
export const ALL_ACTIONS = Object.values(Action).reduce((a, b) => a | b, 0)

/** SMFIP_*: steps a milter can skip (NO*), steps it will not answer (NR_*), and protocol switches. */
export const Protocol = {
  noConnect: 0x01,
  noHelo: 0x02,
  noMail: 0x04,
  noRcpt: 0x08,
  noBody: 0x10,
  noHeaders: 0x20,
  noEndOfHeaders: 0x40,
  noReplyHeader: 0x80,
  noUnknown: 0x100,
  noData: 0x200,
  skip: 0x400,
  rcptRejected: 0x800,
  noReplyConnect: 0x1000,
  noReplyHelo: 0x2000,
  noReplyMail: 0x4000,
  noReplyRcpt: 0x8000,
  noReplyData: 0x10000,
  noReplyUnknown: 0x20000,
  noReplyEndOfHeaders: 0x40000,
  noReplyBody: 0x80000,
  headerLeadingSpace: 0x100000,
} as const

/**
 * The SMFIP_* bits Haraka offers. Not offered: RCPT_REJ (the milter runs inside the rcpt chain, so it never sees a
 * recipient another plugin refused) and the MDS_* sizes (body chunks stay at 65535 bytes).
 */
export const OFFERED_PROTOCOL = Object.entries(Protocol)
  .filter(([k]) => k !== 'rcptRejected')
  .reduce((a, [, v]) => a | v, 0)

/** SMFIM_*: the stage indexes of a v6 macro list request in the option negotiation reply. */
export const MacroStage = {
  connect: 0,
  helo: 1,
  mail: 2,
  rcpt: 3,
  data: 4,
  endOfMessage: 5,
  endOfHeaders: 6,
} as const
export type MacroStageName = keyof typeof MacroStage

/** Postfix's defaults (`milter_*_macros`), used when a milter asks for no list of its own. */
export const DEFAULT_MACROS: Readonly<Record<MacroStageName, readonly string[]>> = {
  connect: ['j', '{daemon_name}', '{daemon_addr}', 'v', '_'],
  helo: ['{tls_version}', '{cipher}', '{cipher_bits}', '{cert_subject}', '{cert_issuer}'],
  mail: ['i', '{auth_type}', '{auth_authen}', '{auth_author}', '{mail_addr}', '{mail_host}', '{mail_mailer}'],
  rcpt: ['{rcpt_addr}', '{rcpt_host}', '{rcpt_mailer}'],
  data: ['i'],
  endOfMessage: ['i'],
  endOfHeaders: [],
}

/** A body chunk's limit without the MDS_* switches (libmilter MILTER_CHUNK_SIZE). */
export const BODY_CHUNK = 65_535

/** Larger replies are a protocol error; a REPLBODY chunk is the biggest legitimate packet. */
export const MAX_PACKET = 1 << 20

export interface Packet {
  readonly code: string
  readonly data: Buffer
}

export function encodePacket(code: string, data: Uint8Array = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5)
  head.writeUInt32BE(data.length + 1, 0)
  head.write(code, 4, 'latin1')
  return Buffer.concat([head, data])
}

/**
 * NUL-terminated strings, as every string field of the protocol is sent. A NUL inside a value (a header of the
 * message may hold one) becomes a space: kept, it would end the field early and shift the next ones, so a macro value
 * could name a macro of its own.
 */
export const cstrings = (...values: readonly string[]): Buffer =>
  Buffer.concat(values.map((v) => Buffer.from(`${v.replaceAll('\0', ' ')}\0`, 'utf8')))

/** Splits NUL-terminated strings; a trailing unterminated piece is kept. */
export function splitCstrings(data: Uint8Array): string[] {
  const text = Buffer.from(data).toString('utf8')
  const parts = text.split('\0')
  if (parts[parts.length - 1] === '') parts.pop()
  return parts
}

export class ProtocolError extends Error {}

/**
 * Reassembles packets from a byte stream. Chunks are joined only once a whole packet (or a length) has arrived, so a
 * large packet sent in small pieces costs linear time.
 */
export class PacketReader {
  #parts: Buffer[] = []
  #size = 0
  /** Bytes needed before the next packet can be read. */
  #need = 4

  push(chunk: Uint8Array): Packet[] {
    this.#parts.push(Buffer.from(chunk))
    this.#size += chunk.length
    const out: Packet[] = []
    while (this.#size >= this.#need) {
      const buf = this.#parts.length === 1 ? (this.#parts[0] as Buffer) : Buffer.concat(this.#parts)
      const len = buf.readUInt32BE(0)
      if (len === 0 || len > MAX_PACKET) throw new ProtocolError(`bad packet length ${len}`)
      if (buf.length < 4 + len) {
        this.#parts = [buf]
        this.#need = 4 + len
        break
      }
      out.push({ code: String.fromCharCode(buf[4] as number), data: buf.subarray(5, 4 + len) })
      const rest = buf.subarray(4 + len)
      this.#parts = rest.length ? [rest] : []
      this.#size = rest.length
      this.#need = 4
    }
    return out
  }
}

export interface Negotiated {
  readonly version: number
  readonly actions: number
  readonly protocol: number
  /** Macro lists the milter asked for (v6 smfi_setsymlist); stages it did not name use DEFAULT_MACROS. */
  readonly macros: Partial<Record<MacroStageName, readonly string[]>>
}

export function encodeOptionNegotiation(actions: number, protocol: number): Buffer {
  const data = Buffer.alloc(12)
  data.writeUInt32BE(MILTER_VERSION, 0)
  data.writeUInt32BE(actions, 4)
  data.writeUInt32BE(protocol, 8)
  return encodePacket(Command.optionNegotiation, data)
}

const STAGE_NAMES = Object.fromEntries(Object.entries(MacroStage).map(([k, v]) => [v, k])) as Record<
  number,
  MacroStageName
>

/** The milter's answer to SMFIC_OPTNEG; refuses bits Haraka did not offer. */
export function decodeOptionNegotiation(data: Buffer, offeredActions: number, offeredProtocol: number): Negotiated {
  if (data.length < 12) throw new ProtocolError('short option negotiation reply')
  const version = data.readUInt32BE(0)
  const actions = data.readUInt32BE(4)
  const protocol = data.readUInt32BE(8)
  if (version < 2 || version > MILTER_VERSION) throw new ProtocolError(`unsupported milter version ${version}`)
  if ((actions & ~offeredActions) !== 0) throw new ProtocolError(`milter wants actions 0x${actions.toString(16)}`)
  if ((protocol & ~offeredProtocol) !== 0)
    throw new ProtocolError(`milter wants protocol steps 0x${protocol.toString(16)}`)
  const macros: Partial<Record<MacroStageName, readonly string[]>> = {}
  let at = 12
  while (at + 4 < data.length) {
    const stage = STAGE_NAMES[data.readUInt32BE(at)]
    const end = data.indexOf(0, at + 4)
    const list = data.toString('utf8', at + 4, end < 0 ? data.length : end)
    if (stage !== undefined) macros[stage] = list.split(/[\s,]+/).filter(Boolean)
    at = end < 0 ? data.length : end + 1
  }
  return { version, actions, protocol, macros }
}

/** SMFIC_CONNECT data: host name, address family, port and address (Postfix sends `U` with no port/address for unknown). */
export function encodeConnect(host: string, ip: string, port: number): Buffer {
  if (ip === '') return Buffer.concat([cstrings(host), Buffer.from('U')])
  const address = unmapIpv4(ip)
  const p = Buffer.alloc(2)
  p.writeUInt16BE(port, 0)
  return Buffer.concat([cstrings(host), Buffer.from(address.includes(':') ? '6' : '4'), p, cstrings(address)])
}

export function encodeMacros(command: CommandCode, values: ReadonlyMap<string, string>): Buffer {
  return Buffer.concat([Buffer.from(command), cstrings(...[...values].flat())])
}

/**
 * A reply code string (`550 5.7.1 text`, or a multi-line `550-5.7.1 a\r\n550 5.7.1 b`) as code, enhanced status and
 * lines. Malformed text is a protocol error.
 */
export function parseReplyCode(text: string): { code: number; enhanced: string | undefined; lines: string[] } {
  const raw = text.split(/\r?\n/).filter((l) => l !== '')
  const first = /^([45]\d\d)[ -]/.exec(raw[0] ?? '')
  if (first === null) throw new ProtocolError(`bad reply code '${text}'`)
  const code = Number(first[1])
  let enhanced: string | undefined
  const lines = raw.map((l) => {
    if (!l.startsWith(String(code))) throw new ProtocolError(`bad reply code '${text}'`)
    let rest = l.slice(4)
    const m = /^([245]\.\d{1,3}\.\d{1,3})(?: |$)/.exec(rest)
    if (m) {
      enhanced ??= m[1]
      rest = rest.slice(m[0].length)
    }
    return rest
  })
  return { code, enhanced, lines }
}
