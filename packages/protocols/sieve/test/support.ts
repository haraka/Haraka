import assert from 'node:assert/strict'
import {
  type CompiledScript,
  compile,
  run,
  type SieveEnvironment,
  SieveMessage,
  type SieveResult,
} from '../src/index.ts'

/** A message from lines joined with CRLF; the header and body are separated by an empty line. */
export function message(...lines: string[]): SieveMessage {
  return new SieveMessage(new TextEncoder().encode(lines.join('\r\n')))
}

/** The edited message of a run as text. */
export async function editedText(r: SieveResult): Promise<string> {
  assert.ok(r.edited, 'expected an edited message')
  return new Response(r.edited.open()).text()
}

export function compiled(source: string, extensions?: Iterable<string>): CompiledScript {
  const c = compile(source, extensions ? { extensions } : {})
  if (!c.ok) assert.fail(`compile failed: ${c.error.message}`)
  return c.script
}

export function compileError(source: string): string {
  const c = compile(source)
  assert.equal(c.ok, false, 'expected a compile error')
  return (c as Extract<typeof c, { ok: false }>).error.message
}

export const ENVELOPE = { from: 'coyote@desert.example.org', to: 'roadrunner@acme.example.com' }

export const ACME = message(
  'Date: Tue, 1 Apr 1997 09:06:31 -0800 (PST)',
  'From: coyote@desert.example.org',
  'To: roadrunner@acme.example.com',
  'Subject: I have a present for you',
  'X-Caffeine: C8H10N4O2',
  'Message-ID: <present@desert.example.org>',
  '',
  "Look, I'm sorry about the whole anvil thing, and I really",
  "didn't mean to try and drop it on you from the top of the",
  'cliff.  I want to try to make it up to you.',
  '',
)

export async function sieve(
  source: string,
  msg: SieveMessage = ACME,
  env: Partial<SieveEnvironment> = {},
): Promise<SieveResult> {
  return run(compiled(source), { message: msg, envelope: ENVELOPE, ...env })
}

/** The actions in a compact form: `keep`, `fileinto:INBOX.x`, `redirect:a@b`, `discard`, `reject:why`. */
export function summary(r: SieveResult): string[] {
  return r.actions.map((a) => {
    switch (a.action) {
      case 'keep':
        return `keep${a.implicit ? '(implicit)' : ''}${a.flags.length ? `[${a.flags.join(' ')}]` : ''}`
      case 'fileinto':
        return `fileinto:${a.mailbox}${a.flags.length ? `[${a.flags.join(' ')}]` : ''}`
      case 'redirect':
        return `redirect:${a.address}${a.copy ? '(copy)' : ''}`
      case 'reject':
      case 'ereject':
        return `${a.action}:${a.reason}`
      case 'vacation':
        return `vacation:${a.reason}`
      case 'notify':
        return `notify:${a.method}`
      default:
        return a.action
    }
  })
}

export async function actions(source: string, msg?: SieveMessage, env?: Partial<SieveEnvironment>): Promise<string[]> {
  const r = await sieve(source, msg, env)
  if (r.error) assert.fail(`runtime error: ${r.error.message}`)
  return summary(r)
}
