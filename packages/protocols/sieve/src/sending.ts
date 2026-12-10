import type { Command, CompiledScript } from './compile.ts'
import type { Position } from './lexer.ts'

/** Commands whose message, or text chosen by the script, goes to an address. */
export type SendingCommand = 'redirect' | 'vacation' | 'notify' | 'reject' | 'ereject'

export interface SendingUse {
  readonly command: SendingCommand
  readonly pos: Position
}

export interface IncludeUse {
  readonly location: 'personal' | 'global'
  readonly name: string
  readonly pos: Position
}

function* walk(commands: readonly Command[]): Generator<Command> {
  for (const c of commands) {
    yield c
    if (c.command === 'if') for (const b of c.branches) yield* walk(b.block)
    else if (c.command === 'foreverypart') yield* walk(c.block)
  }
}

export interface SendingCheckOptions {
  /** Notification URI schemes counted as sending commands (default `['mailto']`). */
  readonly notifySchemes?: Iterable<string>
}

/**
 * Every command in the script that can send a message, in every branch, in source order. A `notify` counts when its
 * method is not constant or its URI scheme is in `notifySchemes` (default `mailto:`).
 */
export function sendingCommands(script: CompiledScript, opts?: SendingCheckOptions): SendingUse[] {
  const schemes = new Set([...(opts?.notifySchemes ?? ['mailto'])].map((s) => s.toLowerCase()))
  const out: SendingUse[] = []
  for (const c of walk(script.commands)) {
    if (c.command === 'notify' && typeof c.method === 'string') {
      const colon = c.method.indexOf(':')
      const scheme = colon > 0 ? c.method.slice(0, colon).toLowerCase() : ''
      if (!schemes.has(scheme)) continue
    }
    if (['redirect', 'vacation', 'notify', 'reject', 'ereject'].includes(c.command))
      out.push({ command: c.command as SendingCommand, pos: c.pos })
  }
  return out
}

/** Every `include` (RFC 6609) in the script, in every branch. */
export function includedScripts(script: CompiledScript): IncludeUse[] {
  const out: IncludeUse[] = []
  for (const c of walk(script.commands))
    if (c.command === 'include') out.push({ location: c.location, name: c.name, pos: c.pos })
  return out
}
