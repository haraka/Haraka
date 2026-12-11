import type { Command, CommandFrame, LiteralData, ParseError, ParserState } from '../../../src/imap/ast.ts'
import { createFramer, defaultFramerLimits } from '../../../src/imap/framer.ts'
import { createParser, type ParserOptions } from '../../../src/imap/parser/index.ts'
import { drive, enc } from './drive.ts'

/** Frames wire text into command frames, accepting every literal (buffered). */
export function frames(input: string | Uint8Array): CommandFrame[] {
  const framer = createFramer({ ...defaultFramerLimits, maxLine: 1 << 20, streamThreshold: 1 << 30 })
  const out: CommandFrame[] = []
  let lines: Uint8Array[] = []
  let literals: LiteralData[] = []
  let binary = false
  for (const e of drive(framer, [typeof input === 'string' ? enc(input) : input])) {
    if (e.type === 'line') lines.push(e.bytes)
    else if (e.type === 'literal-announced') binary = e.binary
    else if (e.type === 'literal') literals.push({ kind: 'buffered', bytes: e.bytes, binary })
    else if (e.type === 'command-end') {
      out.push({ lines, literals })
      lines = []
      literals = []
    }
  }
  return out
}

export const state = (s: Partial<ParserState> = {}): ParserState => ({
  utf8Accept: false,
  uidOnly: false,
  enabled: new Set(['QRESYNC', 'CONDSTORE']),
  state: 'selected',
  ...s,
})

/** Parses one command; a command refused only for its state is retried in the not-authenticated state. */
export function parseText(
  text: string | Uint8Array,
  s: Partial<ParserState> = {},
  options: ParserOptions = {},
): Command | ParseError {
  const parser = createParser(options)
  const [frame] = frames(typeof text === 'string' ? Buffer.from(`${text}\r\n`) : text)
  if (!frame) return { tag: null, reason: 'no frame' }
  const result = parser.parse(frame, state(s))
  if ('reason' in result && / not allowed in /.test(result.reason) && s.state === undefined)
    return parser.parse(frame, state({ ...s, state: 'not-authenticated' }))
  return result
}

export const isError = (r: Command | ParseError): r is ParseError => 'reason' in r
