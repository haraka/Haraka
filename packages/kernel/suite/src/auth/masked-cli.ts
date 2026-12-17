import { parseArgs } from 'node:util'
import type { MaskedEmail, MaskedEmailState } from 'haraka/sasl'
import { type AuthCliIo, withDirectory } from './cli.ts'

export const MASKED_USAGE = `usage: haraka masked [-c <dir>] <command> --user <login>
  list                     address, state, label, created, last message
  create [--description <label>] [--for-domain <origin>] [--prefix <a-z0-9_>]
  enable|disable|delete <address>

A disabled address files its mail in Trash; a deleted one refuses it and is never given out again.`

const STATES: Readonly<Record<string, MaskedEmailState>> = { enable: 'enabled', disable: 'disabled', delete: 'deleted' }

const iso = (ms: number | null) => (ms === null ? '-' : new Date(ms).toISOString())

const line = (m: MaskedEmail) =>
  `${m.email}\t${m.state}\t${m.description || '-'}\t${iso(m.createdAt)}\t${iso(m.lastMessageAt)}\n`

const parse = (argv: readonly string[]) =>
  parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c', default: '.' },
      user: { type: 'string' },
      description: { type: 'string' },
      'for-domain': { type: 'string' },
      prefix: { type: 'string' },
    },
  })

/** `haraka masked`: one user's masked addresses in the directory auth.ini names, one line each. */
export async function runMaskedCli(argv: readonly string[], io: AuthCliIo): Promise<number> {
  const usage = MASKED_USAGE.replace(/^usage: haraka/, `usage: ${io.command ?? 'haraka'}`)
  if (argv.includes('-h') || argv.includes('--help')) {
    io.out(`${usage}\n`)
    return 0
  }
  let args: ReturnType<typeof parse>
  try {
    args = parse(argv)
  } catch (err) {
    io.err(`${(err as Error).message}\n${usage}\n`)
    return 2
  }
  const { values, positionals } = args
  const [sub, address, ...extra] = positionals
  const state = sub === undefined ? undefined : STATES[sub]
  const shape =
    sub === 'list' || sub === 'create' ? address === undefined : state !== undefined && address !== undefined
  if (!shape || extra.length || !values.user) {
    io.err(`${usage}\n`)
    return 2
  }
  const user = values.user
  return withDirectory(values.config, io, async ({ directory }) => {
    const masked = directory.masked
    if (!masked) {
      io.err('this directory keeps no masked addresses\n')
      return 1
    }
    const principal = await directory.lookup(user)
    if (!principal) {
      io.err(`no user ${user}\n`)
      return 1
    }
    if (sub === 'list') {
      for (const m of await masked.list(principal.id)) io.out(line(m))
      return 0
    }
    if (sub === 'create') {
      const m = await masked.create(principal.id, {
        state: 'enabled',
        createdBy: 'CLI',
        ...(values.description !== undefined && { description: values.description }),
        ...(values['for-domain'] !== undefined && { forDomain: values['for-domain'] }),
        ...(values.prefix !== undefined && { emailPrefix: values.prefix }),
      })
      io.out(line(m))
      return 0
    }
    const found = (await masked.list(principal.id)).find((m) => m.email === address?.toLowerCase())
    if (!found) {
      io.err(`${user} has no masked address ${address}\n`)
      return 1
    }
    io.out(line(await masked.update(principal.id, found.id, { state })))
    return 0
  })
}
