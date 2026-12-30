import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { configDir, unreadable } from 'haraka/extension'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger, type DomainName, type Logger, type PrincipalId, type TenantId, textSink } from 'haraka/core'
import { type AuthConfig, authConfigSchema } from './config.ts'
import type { AliasInfo, DirectoryAdmin, DirectoryBackend, DomainInfo, PrincipalRole } from 'haraka/sasl'
import { type CredentialChange, Credentials } from './credentials.ts'
import { parseLanguage } from './directory/domain-language.ts'
import type { SqlDb } from './directory/sql-db.ts'
import { addRoleAliases, ensureRoleAddresses } from './roles.ts'
import { openDirectory, openKv } from './service.ts'
import { SessionStore } from './web/sessions.ts'
import { inWritableDirectory } from './directory/writable.ts'

export const AUTH_USAGE = `usage: haraka auth -c <dir> <command>
  user add <login> [--email <addr>]... [--password-stdin] [--display-name <n>] [--tenant <t>] [--operator|--tenant-admin]
  user passwd <login> --password-stdin [--revoke-app-passwords]
  user role <login> (--add <role>)... (--remove <role>)...   roles: operator, tenant-admin
  user enable|disable|del <login>
  user sign-out-everywhere <login>
  sessions <login>   the live web sessions: id, kind, remembered or not, created, last used, end if unused and its reason, latest end
  user list [--tenant <t>]   name, kind, status, addresses, then the roles when it has any
  domain add <name> [--tenant <t>] [--alias-of <domain>] [--separators <chars>] [--language <tag>] [--dmarc-reports on|off]
  domain set <name> [--separators <chars>|default] [--language <tag>|default] [--dmarc-reports on|off]   separators: some of +-_=.; empty: none;
      language: en or fr-CA, the default for people of the domain who set none;
      dmarc-reports: read and keep the aggregate reports sent to the domain's rua addresses (dmarc_reports.ini enabled)
  domain list
  alias add <address> <target>...
  alias del <address>
  app-password <login> [--label <l>] [--scope <protocol|files>]...
  resolve <address>

postmaster@ and abuse@ of the local domains: haraka roles ensure`

export interface AuthCliIo {
  /** The bin the user ran, named in the usage text; default `haraka`. */
  readonly command?: string
  readonly out: (text: string) => void
  readonly err: (text: string) => void
  /** The password for `--password-stdin`; default: the process's stdin. */
  readonly stdin?: () => Promise<string>
  /** `user del` asks the running server to delete the principal's store data first (the suite's CLI). */
  readonly deleteStoreData?: (configDir: string, principal: PrincipalId) => Promise<void>
}

const readStdin = async () => {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '')
}

const defaultIo: AuthCliIo = {
  out: (t) => void process.stdout.write(t),
  err: (t) => void process.stderr.write(t),
  stdin: readStdin,
}

/** What `withDirectory` hands a command around the directory it opened. */
interface OpenedDirectory {
  readonly cfg: AuthConfig
  readonly log: Logger
  /** The config directory (`<install>/config`), or the install directory itself. */
  readonly dir: string
  readonly directory: DirectoryBackend
  readonly db: SqlDb | null
}

const accessIfPresent = (file: string) => {
  try {
    fs.accessSync(file, fs.constants.R_OK)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

/**
 * Opens the directory auth.ini names in `config` (SQLite WAL and Postgres are safe next to a running server), runs
 * `run` on it and closes it. An error is reported and leaves exit code 1.
 */
export async function withDirectory(
  config: string,
  io: AuthCliIo,
  run: (opened: OpenedDirectory) => Promise<number | void>,
): Promise<number> {
  const dir = configDir(path.resolve(config))
  const log: Logger = createLogger({ sinks: [textSink((l) => io.err(`${l}\n`))], level: 'warn' }, { scope: 'admin' })
  const loader = createConfigLoader({ kind: 'directory', dir, watch: false }, log)
  const root = path.basename(dir) === 'config' ? path.dirname(dir) : dir
  let opened: Awaited<ReturnType<typeof openDirectory>> | undefined
  try {
    // the loader's message for an unreadable file has no errno code
    accessIfPresent(path.join(dir, 'auth.ini'))
    const cfg = (await loader.load('auth.ini', authConfigSchema)).current().value as AuthConfig
    opened = await openDirectory(cfg, root, log, {})
    return (await run({ cfg, log, dir, directory: opened.directory, db: opened.db })) ?? 0
  } catch (err) {
    io.err(`${unreadable(err, undefined, root) ?? (err as Error).message}\n`)
    return 1
  } finally {
    await opened?.close()
    await loader.close()
  }
}

const parseAuthArgs = (argv: readonly string[]) =>
  parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c', default: '.' },
      email: { type: 'string', multiple: true, default: [] },
      scope: { type: 'string', multiple: true, default: [] },
      'password-stdin': { type: 'boolean', default: false },
      'revoke-app-passwords': { type: 'boolean', default: false },
      'display-name': { type: 'string' },
      tenant: { type: 'string' },
      'alias-of': { type: 'string' },
      separators: { type: 'string' },
      language: { type: 'string' },
      'dmarc-reports': { type: 'string' },
      label: { type: 'string' },
      add: { type: 'string', multiple: true, default: [] },
      remove: { type: 'string', multiple: true, default: [] },
      operator: { type: 'boolean', default: false },
      'tenant-admin': { type: 'boolean', default: false },
    },
  })

/**
 * Offline directory management for operators without the admin UI: runs one command on the directory auth.ini names.
 * Returns the exit code.
 */
export async function runAuthCli(argv: readonly string[], io: AuthCliIo = defaultIo): Promise<number> {
  const usage = AUTH_USAGE.replace(/^usage: haraka/, `usage: ${io.command ?? 'haraka'}`)
  if (argv.includes('-h') || argv.includes('--help')) {
    io.out(`${usage}\n`)
    return 0
  }
  let args: ReturnType<typeof parseAuthArgs>
  try {
    args = parseAuthArgs(argv)
  } catch (err) {
    io.err(`${(err as Error).message}\n${usage}`)
    return 2
  }
  const { values, positionals } = args

  // checked before anything is opened: a bad command touches no config, directory or database
  if (positionals[0] === 'help') {
    io.out(`${usage}\n`)
    return 0
  }
  const problem = usageProblem(positionals, values)
  if (problem !== null) {
    io.err(`${problem}\n${usage}`)
    return 2
  }
  return withDirectory(values.config, io, async ({ cfg, log, dir, directory, db }) => {
    const store = openKv(cfg, { get: () => undefined as never, find: () => undefined }, db, log, undefined)
    try {
      const sessions = new SessionStore({
        kv: store.kv,
        idleMs: cfg.web.idle,
        absoluteMs: cfg.web.absolute,
        rememberIdleMs: cfg.web.remember_idle,
        rememberAbsoluteMs: cfg.web.remember_absolute,
      })
      const credentials = new Credentials({ sessions, directory, log })
      const changed = async (principal: PrincipalId, change: CredentialChange, revokeAppPasswords = false) => {
        if (cfg.kv.backend === 'memory')
          io.err('auth.ini [kv] backend = memory: a running server keeps its sessions until it restarts\n')
        await credentials.changed(principal, change, { revokeAppPasswords })
      }
      const deleteStoreData = async (p: PrincipalId) => io.deleteStoreData?.(dir, p)
      if (cfg.kv.backend === 'memory' && positionals[0] === 'sessions')
        io.err('auth.ini [kv] backend = memory: the running server keeps its sessions in its own memory\n')
      await command(directory, positionals, values, io, changed, deleteStoreData, cfg.main.separators, sessions)
    } finally {
      await store.close()
    }
  })
}

const aliasLine = (a: AliasInfo) => `${a.address} -> ${a.targets.join(', ')}\n`
const noAdminLine = (domain: string) =>
  `${domain}: no operator or tenant admin to point postmaster@ and abuse@ at; haraka roles ensure adds them once there is one\n`

export const ROLES_USAGE = `usage: haraka roles ensure [-c <dir>]

Adds the role addresses a local domain lacks: postmaster@ (RFC 5321 §4.5.1) and abuse@ (RFC 2142), aliases of the
domain's first admin (its tenant's first tenant-admin, else the first operator). A domain created by this suite
already has them; an address that already has a destination is left as it is. A read-only directory (LDAP) is
skipped.
Exit 1 when a local domain has no admin to point them at.
`

const parseRoleArgs = (argv: readonly string[]) =>
  parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: { config: { type: 'string', short: 'c', default: '.' } },
  })

/** `haraka roles ensure`; exit 1 when a local domain has no admin to point its role addresses at. */
export async function runRolesCli(argv: readonly string[], io: AuthCliIo = defaultIo): Promise<number> {
  const usage = ROLES_USAGE.replace(/^usage: haraka/, `usage: ${io.command ?? 'haraka'}`)
  if (argv.includes('-h') || argv.includes('--help')) {
    io.out(usage)
    return 0
  }
  let args: ReturnType<typeof parseRoleArgs>
  try {
    args = parseRoleArgs(argv)
  } catch (err) {
    io.err(`${(err as Error).message}\n${usage}`)
    return 2
  }
  const { values, positionals } = args
  if (positionals.length !== 1 || positionals[0] !== 'ensure') {
    io.err(
      `${positionals.length ? `unknown command: roles ${positionals.join(' ')}` : 'roles: missing arguments'}\n${usage}`,
    )
    return 2
  }
  // a wrong -c must not answer "no local domains" over a directory the command then makes
  const config = configDir(path.resolve(values.config))
  if (!fs.existsSync(path.join(config, 'auth.ini'))) {
    io.err(`no auth.ini in ${config}: not a suite install\n`)
    return 1
  }
  return withDirectory(values.config, io, async ({ directory }) => {
    const report = await ensureRoleAddresses(directory)
    if (report === null) return io.out(`${directory.name}: read-only directory, its role addresses are managed there\n`)
    for (const a of report.created) io.out(aliasLine(a))
    for (const name of report.noAdmin) io.out(noAdminLine(name))
    if (report.created.length)
      io.out(`added ${report.created.length} role address${report.created.length === 1 ? '' : 'es'}\n`)
    else if (!report.noAdmin.length)
      io.out(
        report.domains ? 'nothing to add: every local domain has its postmaster@ and abuse@\n' : 'no local domains\n',
      )
    return report.noAdmin.length ? 1 : 0
  })
}

type Values = {
  email: string[]
  scope: string[]
  'password-stdin': boolean
  'revoke-app-passwords': boolean
  'display-name'?: string | undefined
  tenant?: string | undefined
  'alias-of'?: string | undefined
  separators?: string | undefined
  language?: string | undefined
  'dmarc-reports'?: string | undefined
  label?: string | undefined
  add: string[]
  remove: string[]
  operator: boolean
  'tenant-admin': boolean
}

const ROLES: readonly PrincipalRole[] = ['operator', 'tenant-admin']

/** `--add` and `--remove` checked against `ROLES`; `user role` needs at least one of them. */
function roleProblem(add: readonly string[], remove: readonly string[]): string | null {
  if (!add.length && !remove.length) return 'user role: --add or --remove is required'
  for (const role of [...add, ...remove])
    if (!(ROLES as readonly string[]).includes(role)) return `unknown role ${role}: ${ROLES.join(', ')}`
  return null
}

function roleArgs(add: readonly string[], remove: readonly string[]) {
  return { add: add as readonly PrincipalRole[], remove: remove as readonly PrincipalRole[] }
}

/** The fewest positional arguments each command takes. */
const ARITY: Readonly<Record<string, number>> = {
  'user add': 3,
  'user passwd': 3,
  'user role': 3,
  'user enable': 3,
  'user disable': 3,
  'user sign-out-everywhere': 3,
  'user del': 3,
  'user list': 2,
  'domain add': 3,
  'domain set': 3,
  'domain list': 2,
  'alias add': 4,
  'alias del': 3,
  'app-password': 2,
  resolve: 2,
  sessions: 2,
}

/** `--dmarc-reports`: true or false; undefined when absent, null when neither `on` nor `off`. */
const dmarcOption = (v: Values): boolean | null | undefined =>
  v['dmarc-reports'] === undefined
    ? undefined
    : v['dmarc-reports'] === 'on'
      ? true
      : v['dmarc-reports'] === 'off'
        ? false
        : null

/** `user add x` is the command `user add`; every other command is its first word. */
const commandKey = (args: readonly string[]): string | undefined => {
  const [verb, sub] = args
  return verb === 'user' || verb === 'domain' || verb === 'alias' ? `${verb} ${sub}` : verb
}

/** Why `command` would refuse `args` before it touches the directory, or null when it would run. */
function usageProblem(args: readonly string[], v: Values): string | null {
  const key = commandKey(args)
  const dmarcSwitch = dmarcOption(v)
  const least = ARITY[key ?? '']
  if (least === undefined) return `unknown command: ${args.join(' ') || '(none)'}`
  if (args.length < least) return `${args.slice(0, 2).join(' ') || 'command'}: missing arguments`
  if (key === 'user role') return roleProblem(v.add, v.remove)
  if (key === 'user passwd' && !v['password-stdin']) return '--password-stdin is required'
  if (key === 'domain set' && v.separators === undefined && v.language === undefined && dmarcSwitch === undefined)
    return 'domain set: --separators, --language or --dmarc-reports is required'
  if ((key === 'domain set' || key === 'domain add') && dmarcSwitch === null) return '--dmarc-reports must be on or off'
  return null
}

async function command(
  directory: DirectoryBackend,
  args: readonly string[],
  v: Values,
  io: AuthCliIo,
  changed: (principal: PrincipalId, change: CredentialChange, revokeAppPasswords?: boolean) => Promise<void>,
  deleteStoreData: (principal: PrincipalId) => Promise<void>,
  serverSeparators: string,
  sessions: SessionStore,
): Promise<void> {
  const admin = directory.admin
  const separators = (d: DomainInfo) =>
    d.separators === undefined
      ? `separators ${serverSeparators || 'none'} (default)`
      : `separators ${d.separators || 'none'}`
  const language = (d: DomainInfo) => `language ${d.language}`
  const dmarc = (d: DomainInfo) => (d.dmarcReports ? ['dmarc-reports on'] : [])
  const writable = (): DirectoryAdmin => {
    if (!admin) throw new Error(`${directory.name} is read-only`)
    return admin
  }
  const principal = async (login: string) => {
    const p = await directory.lookup(login)
    if (!p) throw new Error(`no principal ${login}`)
    return p
  }
  const password = async () => {
    const pw = await (io.stdin ?? readStdin)()
    if (!pw) throw new Error('empty password')
    return pw
  }
  const tenant = (v.tenant ?? null) as TenantId | null
  const [, sub, arg, ...rest] = args
  switch (commandKey(args)) {
    case 'user add': {
      const login = arg as string
      const roles: PrincipalRole[] = [
        ...(v.operator ? ['operator' as const] : []),
        ...(v['tenant-admin'] ? ['tenant-admin' as const] : []),
      ]
      const pw = v['password-stdin'] ? await password() : null
      const p = await writable().upsertPrincipal({
        kind: 'individual',
        name: login,
        tenant,
        account: null,
        emails: v.email.length ? v.email : login.includes('@') ? [login] : [],
        ...(v['display-name'] ? { displayName: v['display-name'] } : {}),
        disabled: false,
        roles,
      })
      if (pw) await writable().setPassword(p.id, pw)
      return io.out(`added ${p.name}\n`)
    }
    case 'user passwd': {
      const p = await principal(arg as string)
      await writable().setPassword(p.id, await password())
      await changed(p.id, 'password', v['revoke-app-passwords'])
      return io.out(`password set for ${p.name}${v['revoke-app-passwords'] ? '; app passwords revoked' : ''}\n`)
    }
    case 'user role': {
      const { add, remove } = roleArgs(v.add, v.remove)
      const p = await principal(arg as string)
      const roles = new Set(p.roles ?? [])
      for (const role of remove) roles.delete(role)
      for (const role of add) roles.add(role)
      const kept =
        (await writable().upsertPrincipal({ ...p, roles: ROLES.filter((role) => roles.has(role)) })).roles ?? []
      const list = kept.length ? `role${kept.length === 1 ? '' : 's'} ${kept.join(', ')}` : 'no roles'
      return io.out(`${p.name}: ${list}\n`)
    }
    case 'user enable':
    case 'user disable': {
      const p = await principal(arg as string)
      const updated = await writable().upsertPrincipal({ ...p, disabled: sub === 'disable' })
      if (updated.disabled && !p.disabled) await changed(p.id, 'disabled')
      return io.out(`${sub}d ${p.name}\n`)
    }
    case 'user sign-out-everywhere': {
      const p = await principal(arg as string)
      await changed(p.id, 'sign-out-everywhere')
      return io.out(`signed out ${p.name} everywhere\n`)
    }
    case 'sessions': {
      const p = await principal(sub as string)
      const live = await sessions.list(p.id)
      if (!live.length) return io.out(`${p.name}: no sessions\n`)
      const when = (ms: number) => new Date(ms).toISOString()
      for (const { id, session, at, because } of live) {
        const columns = [
          id,
          session.kind,
          session.remember ? 'remembered' : 'not remembered',
          `created ${when(session.createdAt)}`,
          `used ${when(session.seenAt)}`,
          `ends ${when(at)} (${because})`,
          `latest ${when(sessions.absoluteEnd(session))}`,
        ]
        io.out(`${columns.join('\t')}\n`)
      }
      return
    }
    case 'user del': {
      const p = await principal(arg as string)
      if (!(await inWritableDirectory(writable(), p))) throw new Error(`${p.name} is in a read-only directory`)
      // a refusal (legal hold, server down) keeps the principal, so the command can be run again
      await deleteStoreData(p.id)
      await writable().deletePrincipal(p.id)
      await changed(p.id, 'deleted')
      return io.out(`deleted ${p.name}\n`)
    }
    case 'user list': {
      let after: string | undefined
      do {
        const page = await writable().listPrincipals({
          ...(v.tenant ? { tenant } : {}),
          limit: 1000,
          ...(after ? { after } : {}),
        })
        for (const p of page.items)
          io.out(
            `${p.name}\t${p.kind}\t${p.disabled ? 'disabled' : 'enabled'}\t${p.emails.join(',')}${p.roles?.length ? `\t${p.roles.join(',')}` : ''}\n`,
          )
        after = page.next ?? undefined
      } while (after)
      return
    }
    case 'domain add': {
      const aliasOf = v['alias-of']
      const name = arg as DomainName
      const existing = await directory.domain(name)
      const languageOption = v.language === 'default' ? null : parseLanguage(v.language)
      await writable().upsertDomain({
        name,
        tenant,
        kind: aliasOf ? 'alias' : 'local',
        ...(aliasOf ? { aliasOf: aliasOf as DomainName } : {}),
        ...(v.separators === undefined || v.separators === 'default' ? {} : { separators: v.separators }),
        ...(languageOption && { language: languageOption }),
        ...(dmarcOption(v) !== undefined && { dmarcReports: dmarcOption(v) === true }),
      })
      const stored = (await directory.domain(name)) as DomainInfo
      const details = stored.aliasOf
        ? [`alias of ${stored.aliasOf}`]
        : [
            ...(stored.separators === undefined ? [] : [separators(stored)]),
            ...(stored.language ? [language(stored)] : []),
            ...dmarc(stored),
          ]
      const of = details.length ? ` (${details.join(', ')})` : ''
      io.out(`${existing ? 'updated' : 'added'} domain ${stored.name}${of}\n`)
      // made once, with the domain: whatever an admin later does to them is not undone
      if (existing === null && stored.kind === 'local') {
        const { created, noAdmin } = await addRoleAliases(directory, stored)
        for (const a of created) io.out(aliasLine(a))
        if (noAdmin) io.out(noAdminLine(stored.name))
      }
      return
    }
    case 'domain set': {
      const found = await directory.domain(arg as string)
      if (!found) throw new Error(`no domain ${arg}`)
      const next = {
        ...found,
        separators:
          v.separators === undefined ? found.separators : v.separators === 'default' ? undefined : v.separators,
        language:
          v.language === undefined
            ? found.language
            : (parseLanguage(v.language === 'default' ? null : v.language) ?? undefined),
        dmarcReports: dmarcOption(v) === undefined ? found.dmarcReports : dmarcOption(v) === true,
      }
      await writable().upsertDomain(next)
      const stored = (await directory.domain(found.name)) as DomainInfo
      return io.out(
        `${found.name}: ${[separators(stored), ...(stored.language ? [language(stored)] : []), ...dmarc(stored)].join(', ')}\n`,
      )
    }
    case 'domain list':
      for (const d of await writable().listDomains({}))
        io.out(
          `${d.name}\t${d.kind}${
            d.kind === 'local'
              ? `\t${separators(d)}${d.language ? `\t${language(d)}` : ''}${dmarc(d)
                  .map((x) => `\t${x}`)
                  .join('')}`
              : d.aliasOf
                ? `\t${d.aliasOf}`
                : ''
          }\n`,
        )
      return
    case 'alias add':
      await writable().upsertAlias({ address: arg as string, targets: rest, tenant })
      return io.out(`${arg} -> ${rest.join(', ')}\n`)
    case 'alias del':
      await writable().deleteAlias(arg as string)
      return io.out(`deleted ${arg}\n`)
    case 'app-password': {
      const p = await principal(sub as string)
      const { credential, secret } = await writable().createAppPassword(p.id, v.label ?? 'app password', v.scope)
      return io.out(`${secret}\t${credential.id}\t${credential.scopes?.join(',') || 'all protocols'}\n`)
    }
    case 'resolve':
      return io.out(`${JSON.stringify(await directory.resolveAddress(sub as string))}\n`)
  }
}

if (import.meta.main) process.exitCode = await runAuthCli(process.argv.slice(2))
