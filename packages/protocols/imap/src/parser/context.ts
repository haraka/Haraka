import type { Command, ParserState } from '../ast.ts'
import type { Reader } from './reader.ts'

export type CommandBody = Command extends infer C ? (C extends unknown ? Omit<C, 'tag'> : never) : never

export type ParseState = ParserState['state']

/** What a command's grammar sees: session state plus the vocabulary of the active modules. */
export interface Ctx {
  readonly state: ParserState
  readonly tag: string
  readonly uid: boolean
  readonly fetchItems: ReadonlySet<string>
  readonly searchKeys: ReadonlySet<string>
  readonly statusItems: ReadonlySet<string>
  readonly capabilities: ReadonlySet<string>
}

export interface CommandSpec {
  readonly verb: string
  readonly states: readonly ParseState[]
  /** May follow `UID` (RFC 9051 `uid`). */
  readonly uid?: boolean
  /** Without `UID` it addresses messages by sequence number, which UIDONLY (RFC 9586) refuses. */
  readonly bySeq?: boolean
  parse(r: Reader, ctx: Ctx): CommandBody
}

export const ANY: readonly ParseState[] = ['not-authenticated', 'authenticated', 'selected']
export const NOT_AUTH: readonly ParseState[] = ['not-authenticated']
export const AUTH: readonly ParseState[] = ['authenticated', 'selected']
export const SELECTED: readonly ParseState[] = ['selected']
