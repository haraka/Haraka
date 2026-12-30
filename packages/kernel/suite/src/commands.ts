import fs from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import {
  admin,
  adminClient,
  type CliCommand,
  type CliIo,
  configDir,
  type SuiteCommand,
  usageFor,
  wantsHelp,
} from 'haraka/extension'

export const SUITE_USAGE = `  haraka mcp [-c <dir>] [--user <login> --password-file <file>]   MCP operator tools over stdio for the
                                  running server (or HARAKA_TOKEN, or HARAKA_USER and HARAKA_PASSWORD)
  haraka auth -c <dir> <command>  users, domains, aliases, passwords (haraka auth help)
  haraka roles ensure [-c <dir>]  the postmaster@ and abuse@ a local domain lacks
  haraka masked [-c <dir>] list|create|enable|disable|delete --user <login>   a user's masked addresses
  haraka dmarc [-c <dir>] import <file>...|summary <domain>   DMARC aggregate reports: read saved mails, show a domain's results
  haraka blob verify|repair|rebuild <dir>   the blob pack store
  haraka store verify [--repair] [account...] [-c <dir>]   accounts and the share index of the running server
  haraka store orphans [--delete [--yes]] [-c <dir>]   store accounts without a principal; --delete removes them
  haraka store gc [--dry-run] [-c <dir>]   remove the blobs no message or file names (store.ini [gc] interval runs it daily)
  haraka store retention [--dry-run] [-c <dir>]   run the retention policies now (retention.ini enabled)
  haraka store export <login> [-c <dir>]   export a principal's mail, calendars and contacts to the archive
  haraka backup [--list] [-c <dir>] [<dest>]   back up the databases, blobs, queue, config and keys to <dest>, a directory or
                                  s3://bucket/prefix (backup.ini [backup] dest runs it on a schedule)
  haraka restore [-c <dir>] <dest> [--set <YYYY-MM-DD>]   restore a backup into an install with empty directories
  haraka quickstart <domain>      write a working suite install (haraka quickstart --help)`

const MCP_USAGE = `usage: haraka mcp [-c <dir>] [--user <login> --password-file <file>]

MCP operator tools over stdio for the running server named by <dir>/http.ini (HARAKA_URL overrides it).
Credentials: HARAKA_TOKEN, else a session from an operator's login (--user or HARAKA_USER) and password (the first
line of --password-file, or HARAKA_PASSWORD), else the admin token (queue, health and explain only).
`

export interface McpIo extends CliIo {
  readonly input: NodeJS.ReadableStream
  readonly output: { write(text: string): unknown }
  readonly env: Readonly<Record<string, string | undefined>>
}

/**
 * `haraka mcp`: MCP over stdio for the running server's operator (no OAuth on stdio). Bearer: `HARAKA_TOKEN`, else a
 * session from the login and password (`--user`/`--password-file` or the environment), else the admin token
 * (http.ini or `data/admin.token`; queue, health and explain only: the directory API needs an operator's session).
 */
export async function mcpCommand(args: readonly string[], io: McpIo): Promise<number> {
  if (wantsHelp(args)) {
    io.out(usageFor(io, MCP_USAGE))
    return 0
  }
  const { values } = parseArgs({
    args: [...args],
    options: {
      config: { type: 'string', short: 'c', default: '.' },
      user: { type: 'string' },
      'password-file': { type: 'string' },
    },
  })
  const user = values.user ?? io.env.HARAKA_USER
  if (values['password-file'] && !user) {
    io.err(`--password-file needs --user or HARAKA_USER\n${usageFor(io, MCP_USAGE)}`)
    return 2
  }
  // a file, as sudo's env_reset drops HARAKA_PASSWORD and a password in argv shows in ps
  const password = values['password-file']
    ? (await fs.readFile(values['password-file'], 'utf8')).split(/\r?\n/)[0]
    : io.env.HARAKA_PASSWORD
  const client = await adminClient(configDir(path.resolve(values.config)), io.fetch)
  try {
    // HARAKA_URL names another server: plain fetch verifies its certificate for the URL's own host
    const url = io.env.HARAKA_URL ?? client.url
    const fetch = io.env.HARAKA_URL ? io.fetch : client.fetch
    let token = io.env.HARAKA_TOKEN
    const signIn = !token && user && password
    if (signIn) {
      const res = await fetch(`${url}/auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: user, password }),
      })
      if (!res.ok) {
        io.err(`[admin] sign-in as ${user} failed: ${res.status}\n`)
        return 1
      }
      token = ((await res.json()) as { access_token: string }).access_token
    }
    token ||= client.token ?? undefined
    // loaded on demand: only this command needs the MCP code
    const { runMcpStdio } = await import('#mcp')
    return await runMcpStdio({
      url,
      ...(token ? { token } : {}),
      ...(signIn ? { password } : {}),
      ...(user ? { account: user } : {}),
      input: io.input,
      output: io.output,
      errors: { write: io.err },
      fetch,
    })
  } finally {
    await client.close()
  }
}

/**
 * `haraka store verify`: the running server checks each account (UID/MODSEQ/quota/change-log invariants, blobs) and
 * the share index against the ACLs; `--repair` rewrites the index rows that differ. Exit 1 on what is left.
 */
export async function storeVerify(
  dir: string,
  accounts: readonly string[],
  repair: boolean,
  io: CliIo,
): Promise<number> {
  const query = new URLSearchParams(accounts.map((a): [string, string] => ['account', a]))
  if (repair) query.set('repair', 'true')
  const r = (await admin(dir, io, `/store/verify?${query}`, 'POST')) as {
    accounts: number
    mail: { code: string; detail: string }[]
    index: { problems: { account: string; kind: string; object: string; detail: string }[]; repaired: boolean }
    orphans: string[]
  }
  for (const p of r.mail) io.out(`mail ${p.code}: ${p.detail}\n`)
  for (const p of r.index.problems)
    io.out(`index ${p.account} ${p.kind} ${p.object || '-'}: ${p.detail}${r.index.repaired ? ' (repaired)' : ''}\n`)
  for (const account of r.orphans) io.out(`orphan ${account}: no principal owns it (haraka store orphans)\n`)
  const left = r.mail.length + (r.index.repaired ? 0 : r.index.problems.length) + r.orphans.length
  io.out(`${r.accounts} accounts: ${left ? `${left} problems` : 'OK'}\n`)
  return left ? 1 : 0
}

/** The first line the operator types. */
// tests answer through io.stdin; only an operator at a terminal reaches this
/* node:coverage ignore next 9 */
async function firstLine(): Promise<string> {
  const lines = readline.createInterface({ input: process.stdin })
  try {
    for await (const line of lines) return line
    return ''
  } finally {
    lines.close()
  }
}

/**
 * `haraka store orphans [--delete [--yes]]`: the store accounts no principal owns (their principal was deleted from the
 * directory alone). `--delete` asks once, then deletes each the way deleting a principal does; a legal hold keeps one.
 */
export async function storeOrphans(dir: string, del: boolean, yes: boolean, io: CliIo): Promise<number> {
  const { items } = (await admin(dir, io, '/store/orphans')) as { items: string[] }
  if (!items.length) {
    io.out('no orphaned accounts\n')
    return 0
  }
  for (const account of items) io.out(`${account}\n`)
  if (!del) return 0
  if (!yes) {
    io.err(`Delete these ${items.length} accounts with all their mail, calendars and contacts? [y/N] `)
    // tests answer through io.stdin; only an operator at a terminal reaches firstLine
    /* node:coverage ignore next */
    const reply = io.stdin ? (await io.stdin()).toString() : await firstLine()
    if (!['y', 'yes'].includes(reply.trim().toLowerCase())) {
      io.out('nothing deleted\n')
      return 1
    }
  }
  let failed = 0
  for (const account of items) {
    try {
      await admin(dir, io, `/store/orphans/${encodeURIComponent(account)}`, 'DELETE')
      io.out(`deleted ${account}\n`)
    } catch (err) {
      failed++
      io.err(`${(err as Error).message}\n`)
    }
  }
  return failed ? 1 : 0
}

/**
 * `haraka store gc [--dry-run]`: the running server removes the blobs no mail or file row references and no upload
 * still needs; a dry run counts every unreferenced blob, also those the 48 hour grace period would keep.
 */
export async function storeGc(dir: string, dryRun: boolean, io: CliIo): Promise<number> {
  const r = (await admin(dir, io, `/store/gc?dryRun=${dryRun}`, 'POST')) as { removed: number; bytes: number }
  io.out(`${dryRun ? 'would remove up to' : 'removed'} ${r.removed} blobs (${r.bytes} bytes)\n`)
  return 0
}

/** How often `haraka store retention` asks whether its run has ended. */
const RUN_POLL_MS = 250

/**
 * `haraka store retention [--dry-run]`: starts one run now, follows it to its end, and reports it per account and
 * mailbox. Exit 1 on errors.
 */
export async function storeRetention(dir: string, dryRun: boolean, io: CliIo): Promise<number> {
  const { id } = (await admin(dir, io, '/retention/runs', 'POST', { dryRun })) as { id: string }
  let r: {
    status: 'running' | 'done' | 'failed'
    error?: string
    accounts: number
    messages: number
    bytes: number
    archived: number
    held: number
    tombstones: number
    items: { account: string; mailbox: string; messages: number }[]
    errors: string[]
  }
  for (;;) {
    r = (await admin(dir, io, `/retention/runs/${encodeURIComponent(id)}`)) as typeof r
    if (r.status !== 'running') break
    await sleep(RUN_POLL_MS)
  }
  if (r.status === 'failed') {
    io.err(`retention run ${id} failed: ${r.error}\n`)
    return 1
  }
  for (const i of r.items) io.out(`${i.account} ${i.mailbox}: ${i.messages}\n`)
  for (const e of r.errors) io.out(`error ${e}\n`)
  io.out(
    `${dryRun ? 'would delete' : 'deleted'} ${r.messages} messages (${r.bytes} bytes) in ${r.accounts} accounts; ` +
      `${r.archived} archived, ${r.held} accounts held, ${r.tombstones} tombstones trimmed\n`,
  )
  return r.errors.length ? 1 : 0
}

/** `haraka store export <login>`: starts the export and prints where it is written; the admin API reports progress. */
export async function storeExport(dir: string, principal: string, io: CliIo): Promise<number> {
  const r = (await admin(dir, io, '/retention/exports', 'POST', { principal })) as { id: string; location: string }
  io.out(`export ${r.id} started: ${r.location} (GET /api/v1/retention/exports/${r.id})\n`)
  return 0
}

const STORE_USAGE =
  'usage: haraka store verify [--repair] [account...] | orphans [--delete [--yes]] | gc [--dry-run] | ' +
  'retention [--dry-run] | export <login> [-c <dir>]\n'

/** `haraka store verify|orphans|gc|retention|export`. */
const storeCommand: CliCommand = async (args, io) => {
  if (wantsHelp(args)) {
    io.out(usageFor(io, STORE_USAGE))
    return 0
  }
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      repair: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      delete: { type: 'boolean' },
      yes: { type: 'boolean' },
    },
  })
  const [sub, ...rest] = positionals
  const dir = configDir(path.resolve(values.config ?? '.'))
  if (sub === 'verify') return storeVerify(dir, rest, values.repair === true, io)
  if (sub === 'orphans' && rest.length === 0) return storeOrphans(dir, values.delete === true, values.yes === true, io)
  if (sub === 'gc' && rest.length === 0) return storeGc(dir, values['dry-run'] === true, io)
  if (sub === 'retention' && rest.length === 0) return storeRetention(dir, values['dry-run'] === true, io)
  if (sub === 'export' && rest.length === 1) return storeExport(dir, rest[0] as string, io)
  io.err(usageFor(io, STORE_USAGE))
  return 2
}

/** The suite's subcommands of `haraka`. */
export const suiteCommands: Readonly<Record<SuiteCommand, CliCommand>> = {
  // each command loads its package on demand: `haraka --version` and the daemon load none of them
  auth: async (args, io) =>
    (await import('#auth')).runAuthCli(args, {
      command: io.command ?? 'haraka',
      out: io.out,
      err: io.err,
      deleteStoreData: async (dir, principal) =>
        void (await admin(dir, io, `/store/principals/${encodeURIComponent(principal)}/data`, 'DELETE')),
    }),
  roles: async (args, io) =>
    (await import('#auth')).runRolesCli(args, { command: io.command ?? 'haraka', out: io.out, err: io.err }),
  dmarc: async (args, io) =>
    (await import('./dmarc/cli.ts')).runDmarcCli(args, { command: io.command ?? 'haraka', out: io.out, err: io.err }),
  masked: async (args, io) =>
    (await import('#auth')).runMaskedCli(args, { command: io.command ?? 'haraka', out: io.out, err: io.err }),
  quickstart: async (args, io) => (await import('#bundle')).runQuickstartCli(args, io),
  mcp: (args, io) => mcpCommand(args, { ...io, input: process.stdin, output: process.stdout, env: process.env }),
  blob: async (args, io) => {
    const r = await (await import('#blob-pack')).packCli(args)
    ;(r.code === 0 ? io.out : io.err)(`${r.output}\n`)
    return r.code
  },
  store: storeCommand,
  backup: async (args, io) => (await import('./backup/cli.ts')).backupCommand(args, io),
  restore: async (args, io) => (await import('./backup/cli.ts')).restoreCommand(args, io),
}

/** The `haraka` CLI with the suite (`haraka`'s own bin hands over to this one when haraka-suite is installed). */
