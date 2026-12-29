import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants as fsConstants, existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import { userInfo } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { addRoleAliases, type AuthConfig, authConfigSchema, type DirectoryAdmin, openDirectory } from '#auth'
import { autoconfigConfigShape, clientSettings } from '#autoconfig'
import { schema } from '@haraka/config/schema'
import { createLogger, type DnsResolver, type DomainName, type PrincipalId } from 'haraka/core'
import { canonicalAddress, parseDomain } from 'haraka/idna'
import {
  type AuthorityFinder,
  authoritativeOnly,
  DkimKeyDirectory,
  type DnsRecord,
  type DoctorReport,
  domainRecords,
  findAuthority,
  mxHosts,
  noteGeneratedPassword,
  type OnboardConfig,
  onboardConfigShape,
  runDoctor,
  zoneFile,
} from '#onboard'

/** Port numbers for the listeners; `ephemeral` binds every one to port 0 (tests). */
export type PortPlan = 'standard' | 'ephemeral' | { readonly offset: number }

export interface QuickstartOptions {
  readonly domain: string
  /** The install root to create. */
  readonly dir: string
  /** The server's host name (config/me, MX, client settings). Default `mail.<domain>`. */
  readonly host?: string
  /** The first operator; default `admin@<domain>`. */
  readonly admin?: string
  /** Default: a generated one, printed once. */
  readonly password?: string
  /** Write the password to this file (mode 0600) instead of the output; unattended installs keep it out of logs. */
  readonly passwordFile?: string
  readonly ports?: PortPlan
  /**
   * Listen address. Default with standard ports: `::` when `ipv6` names an address (on Linux that binds IPv4 too),
   * else `0.0.0.0` (a host with IPv6 off cannot bind `::`); `127.0.0.1` with other ports.
   */
  readonly listen?: string
  /** Public addresses for SPF, A/AAAA and the PTR check. */
  readonly ipv4?: readonly string[]
  readonly ipv6?: readonly string[]
  /** Blob store: `pack` (segment files) or `fs` (one file per blob). Default `pack`. */
  readonly blob?: 'pack' | 'fs'
  /** Write over an existing install. */
  readonly force?: boolean
  /** Print how to start the server; default true. The Docker image starts it itself. */
  readonly startHint?: boolean
}

export interface QuickstartSeams {
  /** A first TLS certificate for these names (PEM). */
  readonly certificate: (names: readonly string[]) => { readonly key: string; readonly cert: string }
  /** The resolver that finds the zone's name servers for the check; null skips the check. */
  readonly dns: DnsResolver | null
  /** Default `findAuthority(dns)`. */
  readonly authority?: AuthorityFinder
  readonly out: (text: string) => void
  readonly now?: () => number
  /** Builds the browser apps of this checkout; default `buildUiPackages()`. */
  readonly buildUi?: () => Promise<UiBuilds>
}

export interface QuickstartResult {
  readonly dir: string
  readonly admin: string
  readonly password: string
  readonly records: readonly DnsRecord[]
  readonly doctor: DoctorReport | null
}

const SERVICES = [
  'auth',
  // the DKIM keys deliver (ARC), outbound (DSNs) and dkim_sign sign with
  'dkim-keys',
  'store',
  'smtp',
  'managesieve',
  'deliver',
  // mailing lists: a list principal is one only once it has list settings (admin UI, Lists)
  'lists',
  'outbound',
  'imap',
  'pop3',
  'jmap',
  'mcp',
  'dav',
  'webmail',
  'autoconfig',
  'onboard',
  'admin-ui',
]

export type Ini = Readonly<Record<string, Readonly<Record<string, string | number | boolean>>>>

export function ini(sections: Ini): string {
  return `${Object.entries(sections)
    .map(([name, keys]) => [`[${name}]`, ...Object.entries(keys).map(([k, v]) => `${k}=${v}`)].join('\n'))
    .join('\n\n')}\n`
}

export interface UiPackage {
  /** The app: its sources in `ui/<name>/`, built into `ui-dist/<name>/` by `npm run <name>:build`. */
  readonly name: string
  /** The package directory. */
  readonly dir: string
}

/** The browser apps of this package: a checkout has `ui/` sources, an installed package ships `ui-dist/`. */
export const UI_PACKAGES: readonly UiPackage[] = ['webmail', 'admin-ui'].map((name) => ({
  name,
  dir: path.resolve(fileURLToPath(new URL('../../', import.meta.url))),
}))

export interface UiBuilds {
  /** The apps built. */
  readonly built: readonly string[]
  /** One line per app that could not be built here: what to run, as whom. */
  readonly notices: readonly string[]
}

const canWrite = (dir: string) =>
  fs.access(dir, fsConstants.W_OK).then(
    () => true,
    () => false,
  )

/** The build swaps `ui-dist/<name>/` for a sibling: it needs write access to `ui-dist/`, else to the package directory. */
async function canBuildIn(dir: string): Promise<boolean> {
  const out = path.join(dir, 'ui-dist')
  return existsSync(out) ? canWrite(out) : canWrite(dir)
}

/** `npm run <name>:build` in `dir`; fails with the script's last output line (npm's own logging is silenced). */
async function npmBuildUi(dir: string, name: string): Promise<void> {
  const child = spawn('npm', ['run', `${name}:build`, '--silent'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (d: Buffer) => {
      output += d
    })
  // 'close' comes after the last output, 'exit' may not
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (c) => resolve(c))
  })
  if (code !== 0) throw new Error(output.trim().split('\n').at(-1) || `exit ${code}`)
}

/**
 * Builds the browser apps of this checkout, so a server that later runs from a tree it cannot write to (a source
 * install with a service user) finds them built. Apps without `ui/` sources are skipped: they ship built.
 */
export async function buildUiPackages(
  packages: readonly UiPackage[] = UI_PACKAGES,
  run: (dir: string, name: string) => Promise<void> = npmBuildUi,
): Promise<UiBuilds> {
  const built: string[] = []
  const notices: string[] = []
  for (const p of packages) {
    if (!existsSync(path.join(p.dir, 'ui', p.name, 'main.tsx'))) continue
    const advice = `run "cd ${p.dir} && npm run ${p.name}:build" as the owner of ${p.dir}`
    if (!(await canBuildIn(p.dir))) {
      notices.push(`${p.name}: not built: ${p.dir} is not writable by ${userInfo().username}; ${advice}`)
      continue
    }
    try {
      await run(p.dir, p.name)
      built.push(p.name)
    } catch (err) {
      notices.push(`${p.name}: not built: npm run ${p.name}:build failed (${(err as Error).message}); ${advice}`)
    }
  }
  return { built, notices }
}

/** A password users can read back: 20 base32 characters, 100 bits. */
export function generatedPassword(): string {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'
  return [...randomBytes(20)].map((b) => alphabet[b % 32]).join('')
}

export function portsOf(plan: PortPlan) {
  const std = {
    mx: 25,
    submission: 587,
    submissions: 465,
    imap: 143,
    imaps: 993,
    pop3: 110,
    pop3s: 995,
    managesieve: 4190,
    http: 443,
  }
  if (plan === 'standard') return std
  const add = plan === 'ephemeral' ? null : plan.offset
  return Object.fromEntries(Object.entries(std).map(([k, v]) => [k, add === null ? 0 : v + add])) as typeof std
}

/**
 * `autoconfig.ini`: what clients are told, and the DNS records name. The provider name stays unset, so each client
 * shows the domain of the address it sets up. Offset ports are the listeners' (`portsOf`); ephemeral ones are not
 * known yet, so clients are told the standard ones.
 */
export function autoconfigSections(host: string, ports: PortPlan = 'standard'): Ini {
  const main = { host }
  const mta_sts = { mode: 'testing' }
  if (typeof ports !== 'object') return { main, mta_sts }
  const p = portsOf(ports)
  return {
    main: { ...main, https_port: p.http },
    imap: { port: p.imaps },
    pop3: { port: p.pop3s },
    submission: { port: p.submissions },
    submission_starttls: { port: p.submission },
    mta_sts,
  }
}

/** The config files of a suite install (path relative to the root → content). Absolute paths keep it location-proof. */
export function quickstartFiles(
  o: Required<Pick<QuickstartOptions, 'domain' | 'dir' | 'host'>> & QuickstartOptions,
  authSecret = randomBytes(32).toString('hex'),
) {
  const root = path.resolve(o.dir)
  const data = (p: string) => path.join(root, 'data', p)
  const ports = portsOf(o.ports ?? 'standard')
  const standard = o.ports === undefined || o.ports === 'standard'
  const listen = o.listen ?? (!standard ? '127.0.0.1' : o.ipv6?.length ? '::' : '0.0.0.0')
  const ip6 = listen.includes(':') ? `[${listen}]` : listen
  const publicPort = (p: number, std: number) => (p === std || p === 0 ? '' : `:${p}`)
  const url = `https://${o.host}${publicPort(ports.http, 443)}`
  const files: Record<string, string> = {
    'config/me': `${o.host}\n`,
    'config/services': `# Services in start order. Written by haraka quickstart.\n${SERVICES.join('\n')}\n`,
    'config/plugins': [
      '# Mail authentication: SPF at MAIL, DKIM/ARC/DMARC after DATA, Authentication-Results, Junk.',
      'spf',
      'dkim',
      'arc',
      'dmarc',
      'auth_results',
      'junk',
      'junk_classify',
      '# Native DKIM signing of outgoing mail with the keys in config/dkim (onboard manages them).',
      'dkim_sign',
      '# Calendar invitations and replies arriving by mail (iMIP) update the recipient calendars (dav.ini [scheduling]).',
      'imip',
      '',
    ].join('\n'),
    'config/log.ini': ini({ main: { level: 'info', format: 'text' } }),
    'config/smtp.ini': ini({
      main: { nodes: 0, drain_timeout: '10s' },
      'listener:mx': { host: listen, port: ports.mx, tls: 'starttls', auth: 'none' },
      'listener:submission': { host: listen, port: ports.submission, tls: 'starttls', auth: 'required' },
      'listener:submissions': { host: listen, port: ports.submissions, tls: 'implicit', auth: 'required' },
    }),
    'config/tls.ini': ini({ main: { key: 'tls_key.pem', cert: 'tls_cert.pem', min_version: 'TLSv1.2' } }),
    'config/http.ini': ini({ main: { host: listen, port: ports.http, tls: true } }),
    'config/queue.ini': ini({ main: { dir: path.join(root, 'queue') } }),
    'config/store.ini': ini({
      main: { driver: 'sqlite', blob: o.blob ?? 'pack' },
      processes: { count: 0 },
      sqlite: { dir: data('accounts') },
      fs: { dir: data('blobs') },
      pack: { dir: data('blobs-pack') },
      search: { dir: data('search') },
    }),
    'config/outbound.ini': ini({ main: { me: o.host } }),
    'config/deliver.ini': ini({ main: { concurrency: 4 }, srs: { secret: randomBytes(24).toString('hex') } }),
    'config/managesieve.ini': ini({
      'listener:managesieve': { host: listen, port: ports.managesieve, tls: 'starttls' },
    }),
    'config/auth.ini': ini({
      main: { secret_key: authSecret },
      directory: { backend: 'sqlite', path: data('directory.sqlite') },
      web: { origins: url },
    }),
    'config/imap.ini': ini({ listener: { imap: `${ip6}:${ports.imap}`, imaps: `${ip6}:${ports.imaps}` } }),
    'config/pop3.ini': ini({ listener: { pop3: `${ip6}:${ports.pop3}`, pop3s: `${ip6}:${ports.pop3s}` } }),
    'config/jmap.ini': ini({ main: { hostname: o.host, public_url: url } }),
    'config/mcp.ini': ini({ main: { enabled: true, public_url: url } }),
    'config/dav.ini': ini({ main: { allow_insecure: false } }),
    'config/autoconfig.ini': ini(autoconfigSections(o.host, o.ports)),
    'config/onboard.ini': ini({
      main: { mx: o.host, ipv4: (o.ipv4 ?? []).join(','), ipv6: (o.ipv6 ?? []).join(',') },
      acme: { enabled: false, email: `postmaster@${o.domain}`, listen: ports.http === 443 ? `${ip6}:80` : '' },
    }),
    'config/dkim_sign.ini': ini({ main: { keys_dir: path.join(root, 'config', 'dkim') } }),
    'config/arc.ini': ini({ seal: { domain: o.domain } }),
  }
  return files
}

/** Inside the install root: quickstart writes the config here, and moves it into `config/` once all of it is written. */
const STAGING = '.quickstart'

/**
 * Moves the staged config into `target`: in one rename where `target` is absent or empty, so a quickstart that dies
 * leaves no partial config; else (`--force`) file by file, `services` last, which the Docker entrypoint takes as the
 * sign of an install.
 */
async function placeConfig(staged: string, target: string): Promise<void> {
  // removes only an empty directory
  await fs.rmdir(target).catch(() => undefined)
  try {
    return await fs.rename(staged, target)
  } catch (err) {
    if (!['ENOTEMPTY', 'EEXIST'].includes((err as NodeJS.ErrnoException).code as string)) throw err
  }
  const names = (await fs.readdir(staged)).sort((a, b) => Number(a === 'services') - Number(b === 'services'))
  for (const name of names) await fs.rename(path.join(staged, name), path.join(target, name))
}

/**
 * The config files in `root/config`, or in `root` itself when it is a config dir: a v3 install has no
 * `config/services`, and quickstart would overwrite its `plugins`, `smtp.ini` and `me` without a backup.
 */
async function configFiles(root: string): Promise<string[]> {
  const files = async (dir: string) =>
    (await fs.readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isFile()).map((e) => e.name)
  const inConfig = await files(path.join(root, 'config'))
  if (inConfig.length > 0) return inConfig.sort()
  return (await files(root)).filter((f) => f.endsWith('.ini') || ['plugins', 'me', 'host_list'].includes(f)).sort()
}

/** `writeFile`'s mode applies only to a new file (and the umask masks it), so the mode is set again after writing. */
async function writeSecret(file: string, content: string): Promise<void> {
  await fs.writeFile(file, content, { mode: 0o600 })
  await fs.chmod(file, 0o600)
}

const parse = <T>(s: { '~standard': { validate(v: unknown): unknown } }, v: unknown): T => {
  const r = s['~standard'].validate(v) as { value?: T; issues?: unknown }
  if (r.issues) throw new Error(`quickstart: invalid generated config: ${JSON.stringify(r.issues)}`)
  return r.value as T
}

/**
 * `haraka quickstart <domain>`: writes a working install (SMTP, IMAP, JMAP, webmail, admin; SQLite + blob-fs), creates
 * the first operator, a DKIM key and a self-signed certificate, prints the DNS records to publish and runs the doctor.
 */
export async function quickstart(options: QuickstartOptions, seams: QuickstartSeams): Promise<QuickstartResult> {
  const parsedDomain = parseDomain(options.domain)
  if (!parsedDomain.ok) throw new Error(`quickstart: not a domain name: ${options.domain} (${parsedDomain.reason})`)
  const domain = parsedDomain.domain
  const parsedHost = parseDomain(options.host ?? `mail.${domain}`)
  if (!parsedHost.ok) throw new Error(`quickstart: not a host name: ${options.host} (${parsedHost.reason})`)
  const host = parsedHost.domain
  const admin = options.admin ? (canonicalAddress(options.admin) ?? options.admin.toLowerCase()) : `admin@${domain}`
  if (!admin.endsWith(`@${domain}`)) throw new Error(`quickstart: the admin address must be in ${domain}`)
  const root = path.resolve(options.dir)
  const staging = path.join(root, STAGING)
  // a run that died left its files here, never in config/
  await fs.rm(staging, { recursive: true, force: true })
  const existing = await configFiles(root)
  if (existing.length > 0 && !options.force)
    throw new Error(
      `quickstart: ${root} holds a Haraka config (${existing.slice(0, 3).join(', ')}${existing.length > 3 ? ', …' : ''}): use a new --dir, or --force to overwrite it`,
    )
  const password = options.password ?? generatedPassword()
  const authSecret = randomBytes(32).toString('hex')
  const files = quickstartFiles({ ...options, domain, host, dir: root }, authSecret)

  for (const d of ['data', 'queue']) await fs.mkdir(path.join(root, d), { recursive: true, mode: 0o750 })
  const staged = path.join(staging, 'config')
  await fs.mkdir(staged, { recursive: true, mode: 0o750 })
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(staging, name)
    if (name === 'config/auth.ini' || name === 'config/deliver.ini') await writeSecret(file, content)
    else await fs.writeFile(file, content, { mode: 0o644 })
  }
  const tls = seams.certificate([host, `mta-sts.${domain}`, `autoconfig.${domain}`, `autodiscover.${domain}`])
  await writeSecret(path.join(staged, 'tls_key.pem'), tls.key)
  await fs.writeFile(path.join(staged, 'tls_cert.pem'), tls.cert)

  // the first operator, written straight into the directory so no password sits in a config file
  const log = createLogger({ sinks: [] }, { scope: 'boot' })
  const authCfg = parse<AuthConfig>(authConfigSchema, {
    main: { secret_key: authSecret },
    directory: { backend: 'sqlite', path: path.join(root, 'data', 'directory.sqlite') },
  })
  const dir = await openDirectory(authCfg, root, log, {})
  try {
    // the SQLite directory opened above is always writable
    const a = dir.directory.admin as DirectoryAdmin
    const fresh = (await dir.directory.domain(domain)) === null
    await a.upsertDomain({ name: domain as DomainName, tenant: null, kind: 'local' })
    const existing = await dir.directory.lookup(admin)
    const p =
      existing ??
      (await a.upsertPrincipal({
        kind: 'individual',
        name: admin,
        tenant: null,
        account: null,
        emails: [admin],
        disabled: false,
        members: [] as PrincipalId[],
        roles: ['operator'],
      }))
    await a.setPassword(p.id, password)
    if (options.password === undefined) await noteGeneratedPassword(root, dir.directory, p.id)
    // RFC 5321 §4.5.1: postmaster must exist; it also receives the DMARC and TLS-RPT reports
    if (fresh)
      await addRoleAliases(
        dir.directory,
        { name: domain as DomainName, tenant: null, kind: 'local' },
        { target: admin },
      )
  } finally {
    await dir.close()
  }

  // --force keeps the install's keys; a new install's go into place with the rest of its config
  const installed = path.join(root, 'config', 'dkim')
  const keys = new DkimKeyDirectory(existsSync(installed) ? installed : path.join(staged, 'dkim'), seams.now)
  if (!(await keys.list(domain)).some((k) => k.state === 'active')) await keys.generate(domain)
  const dkim = await keys.list(domain)

  // validated before the config goes into place: a port offset past 65535 must leave no install behind
  const onboardCfg = parse<OnboardConfig>(schema(onboardConfigShape), {
    main: { mx: host, ipv4: (options.ipv4 ?? []).join(','), ipv6: (options.ipv6 ?? []).join(',') },
  })
  const client = clientSettings(parse(schema(autoconfigConfigShape), autoconfigSections(host, options.ports)), host)
  const records = domainRecords({ domain, me: host, config: onboardCfg, client, dkim })

  const ui = await (seams.buildUi ? seams.buildUi() : buildUiPackages())
  await placeConfig(staged, path.join(root, 'config'))
  await fs.rm(staging, { recursive: true, force: true })

  const out = seams.out
  out(`Haraka is set up in ${root}\n\n`)
  const passwordFile = options.passwordFile ? path.resolve(options.passwordFile) : undefined
  if (passwordFile) await writeSecret(passwordFile, `${password}\n`)
  const shown = passwordFile ? `written to ${passwordFile}` : password
  const note = options.password ? '' : `   (generated: ${passwordFile ? '' : 'shown once, '}change it in the admin UI)`
  out(`  admin:     ${admin}\n  password:  ${shown}${note}\n`)
  const ports = portsOf(options.ports ?? 'standard')
  const web = `https://${host}${ports.http === 443 ? '' : `:${ports.http}`}`
  out(`  admin UI:  ${web}/admin/\n  webmail:   ${web}/webmail/\n  MCP:       ${web}/mcp  (AI assistants)\n`)
  if (client.dav)
    out(
      `  CalDAV:    ${client.dav.url}  (calendars)\n  CardDAV:   ${client.dav.url}  (contacts)\n` +
        `  Apple:     ${web}/mobileconfig?email=${admin}  (mail, calendars and contacts in one profile)\n`,
    )
  out('\n')
  if (options.startHint !== false) {
    out('Run it as a service: see https://harakamail.com/start/mail-server#run-it-as-a-service\n')
    out(`For a foreground run:\n\n  haraka-suite -c ${root}\n\n`)
  }
  out('The certificate is self-signed: browsers and mail clients warn until you set [acme] enabled=true in\n')
  out("config/onboard.ini (Let's Encrypt, HTTP-01 on port 80) or put a real certificate in config/tls_*.pem.\n\n")
  if (ui.built.length) out(`Built ${ui.built.join(', ')} of this checkout.\n\n`)
  if (ui.notices.length) {
    out('The webmail and admin UI apps are not built; they answer 503 until they are:\n')
    for (const n of ui.notices) out(`  ${n}\n`)
    out('\n')
  }
  out(`Publish these DNS records for ${domain} (zone-file form):\n\n${zoneFile(records)}\n\n`)
  out(`Reverse DNS (PTR) of the server's addresses must name ${host}; ask your hosting provider.\n\n`)

  let doctor: DoctorReport | null = null
  if (seams.dns) {
    // nothing is published yet: asked through the resolver, every record would sit in its cache as "no record" for
    // up to the zone's negative TTL after the operator publishes it. The zone's name servers keep no such cache.
    const authority = await (seams.authority ?? findAuthority(seams.dns))(domain)
    if (authority === null)
      out(`DNS check skipped: no name server of ${domain}'s zone answered. Check the records from the admin UI.\n`)
    else {
      doctor = await runDoctor(
        { domain, records, mxHosts: mxHosts({ config: onboardCfg, me: host }), addresses: [], mtaStsPolicy: null },
        { dns: authoritativeOnly(authority), ...(seams.now ? { now: seams.now } : {}) },
      )
      out(
        `DNS check on the ${authority.zone} name servers (re-run it from the admin UI once the records are published):\n\n`,
      )
      for (const c of doctor.checks)
        out(`  ${c.status.padEnd(7)} ${c.id}${c.status === 'ok' ? '' : `: ${c.message}`}\n`)
      out(
        `\n${doctor.ok ? 'All required records are in place.' : 'Some required records are missing or wrong (see above).'}\n`,
      )
    }
  }

  return { dir: root, admin, password, records, doctor }
}
