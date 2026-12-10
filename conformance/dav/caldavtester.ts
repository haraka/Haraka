import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { Writer } from '../../tools/lib/process.ts'
import { containerName, docker } from '../lib/docker.ts'
import { startDavServer } from './server.ts'

/** CalDAVTester and PyCalendar (both Apache-2.0) run as a black box in a Python 2.7 container. */
export const CALDAVTESTER_REPO = 'https://github.com/apple/ccs-caldavtester.git'
export const PYCALENDAR_REPO = 'https://github.com/apple/ccs-pycalendar.git'
export const PYTHON_IMAGE = 'python:2.7-slim'

/** The serverinfo features this server has; tests requiring others are skipped by CalDAVTester itself. */
export const FEATURES = [
  'COPY Method',
  'MOVE Method',
  'Extended MKCOL',
  'ctag',
  'current-user-principal',
  'sync-report',
  'sync-report-limit',
  'well-known',
  'carddav',
  'caldav',
  'no-duplicate-uids',
  'implicit-scheduling',
] as const

/** What the sharing suites need besides `FEATURES`: delegation, sharing and principal search. */
export const SHARING_FEATURES = [
  'proxy',
  'shared-calendars',
  'principal-property-search REPORT',
  'principal-search-property-set REPORT',
  'calendarserver-principal-search REPORT',
] as const

/**
 * The sharing, delegation and ACL suites (`--suite sharing`). Sharing here is instant: the suites built on
 * CalendarServer's invitations and notification collection fail by design; expected.json names each difference.
 */
export const SHARING_FILES = [
  'calendaruserproxy',
  'aclreports',
  'sharing-calendars',
  'sharing-peruser-data',
  'sharing-unshare',
  'sharing-errors',
].map((f) => `CalDAV/${f}.xml`)

/** The CalDAV suites for calendars without scheduling, sharing or CalendarServer extensions (09 §7 D5). */
export const CALDAV_FILES = [
  'bad-ical',
  'conditional',
  'copymove',
  'ctag',
  'current-user-principal',
  'delete',
  'depthreports',
  'duplicate_uids',
  'encodedURIs',
  'errors',
  'floating',
  'freebusy',
  'get',
  'json',
  'limits',
  'mkcalendar',
  'nonascii',
  'options',
  'propfind',
  'proppatch',
  'put',
  'recurrenceput',
  'reports',
  'sync-report',
  'timezones',
  'vtodos',
  'well-known',
  // scheduling (RFC 6638) between the test accounts
  'schedulepost',
  'scheduleprops',
  'implicitscenario1',
  'implicitreschedule',
  'implicitcancels',
].map((f) => `CalDAV/${f}.xml`)

/**
 * Substitutions that map CalendarServer's URL layout onto `/dav/`: principals and homes are keyed by
 * account id, which the test accounts make equal to the login, so `__uids__` and `users` paths coincide.
 */
export const SUBSTITUTIONS: Readonly<Record<string, string>> = {
  '$root:': '/dav/',
  '$principals_uids:': '$principalcollection:',
  '$principals_users:': '$principalcollection:',
  '$addressbooks_uids:': '$addressbooks:',
  '$addressbooks_users:': '$addressbooks:',
  '$calendars_uids:': '$calendars:',
  '$calendars_users:': '$calendars:',
  '$userguid%d:': 'user%02d',
  '$useradminguid:': 'admin',
  '$userapprenticeguid:': 'apprentice',
  '$i18nguid:': 'i18nuser',
  '$addressbook:': 'default',
  '$calendar:': 'default',
  '$tasks:': 'default',
  // the request-URI is not itself a member of a sync-collection result
  '$calendar_sync_extra_items:': '[]',
  '$calendar_sync_extra_count:': '0',
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** CalDAVTester's own serverinfo.xml pointed at this server. */
export function serverInfo(
  template: string,
  host: string,
  port: number,
  features: readonly string[] = FEATURES,
): string {
  let out = template
    .replace(/<host>[^<]*<\/host>/, `<host>${host}</host>`)
    .replace(/<nonsslport>[^<]*<\/nonsslport>/, `<nonsslport>${port}</nonsslport>`)
    // scheduling here is synchronous: an inbox item is there when the PUT returns, so a missing one fails fast
    .replace(/<waitcount>[^<]*<\/waitcount>/, '<waitcount>8</waitcount>')
    .replace(
      /<features>[\s\S]*?<\/features>/,
      `<features>${features.map((f) => `<feature>${f}</feature>`).join('')}</features>`,
    )
  for (const [key, value] of Object.entries(SUBSTITUTIONS)) {
    const re = new RegExp(`(<key>${escapeRegExp(key)}</key>\\s*<value>)[^<]*(</value>)`)
    if (!re.test(out)) throw new Error(`serverinfo.xml has no substitution ${key}`)
    out = out.replace(re, (_m, a: string, b: string) => `${a}${value}${b}`)
  }
  return out
}

/**
 * A test file adapted to this server: a `<start>` that deletes an address book or calendar re-creates it at once,
 * because a deleted default collection is not re-created and the rest of the start PUTs into it.
 */
export function adaptTest(xml: string): string {
  return xml.replace(/<start>[\s\S]*?<\/start>/, (start) =>
    start.replace(
      /<request>\s*<method>DELETE<\/method>\s*<ruri>(\$(?:addressbook|calendar)path\d+:\/)<\/ruri>\s*<\/request>/g,
      (del, ruri: string) => `${del}<request><method>MKCOL</method><ruri>${ruri}</ruri></request>`,
    ),
  )
}

/** Clones both repositories into `dir` once (inputs only). */
export async function fetchCalDavTester(dir: string, git = 'git'): Promise<{ tester: string; pycalendar: string }> {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  const tester = path.join(dir, 'ccs-caldavtester')
  const pycalendar = path.join(dir, 'ccs-pycalendar')
  if (!fs.existsSync(tester)) await run(git, ['clone', '--depth', '1', CALDAVTESTER_REPO, tester])
  if (!fs.existsSync(pycalendar)) await run(git, ['clone', '--depth', '1', PYCALENDAR_REPO, pycalendar])
  return { tester, pycalendar }
}

/** Writes serverinfo.xml and the adapted CardDAV and CalDAV tests into `<dir>/config`; returns that directory. */
export function prepare(
  tester: string,
  dir: string,
  host: string,
  port: number,
  features: readonly string[] = FEATURES,
): string {
  const config = path.join(dir, 'config')
  const server = path.join(tester, 'scripts', 'server')
  fs.mkdirSync(config, { recursive: true })
  fs.writeFileSync(
    path.join(config, 'serverinfo.xml'),
    serverInfo(fs.readFileSync(path.join(server, 'serverinfo.xml'), 'utf8'), host, port, features),
  )
  fs.copyFileSync(path.join(server, 'serverinfo.dtd'), path.join(config, 'serverinfo.dtd'))
  for (const suite of ['CardDAV', 'CalDAV']) {
    const source = path.join(tester, 'scripts', 'tests', suite)
    const tests = path.join(config, 'tests', suite)
    fs.mkdirSync(tests, { recursive: true })
    for (const f of fs.readdirSync(source)) {
      const text = fs.readFileSync(path.join(source, f), 'utf8')
      fs.writeFileSync(path.join(tests, f), f.endsWith('.xml') ? adaptTest(text) : text)
    }
  }
  return config
}

export interface CalDavTesterRun {
  readonly tester: string
  readonly pycalendar: string
  readonly config: string
  /** Relative to the tests directory, e.g. `CardDAV/put.xml`. */
  readonly files: readonly string[]
  readonly name: string
  readonly network?: string
}

export function caldavtesterArgs(o: CalDavTesterRun): string[] {
  return [
    'run',
    '--rm',
    '--name',
    o.name,
    ...(o.network ? ['--network', o.network] : []),
    '-v',
    `${path.resolve(o.tester)}:/cdt:ro`,
    '-v',
    `${path.resolve(o.pycalendar)}:/pycal:ro`,
    '-v',
    `${path.resolve(o.config)}:/cfg:ro`,
    PYTHON_IMAGE,
    'sh',
    '-c',
    `pip install -q /pycal >/dev/null 2>&1; cd /cdt && python testcaldav.py -s /cfg/serverinfo.xml -x /cfg/tests --print-details-onfail ${o.files.join(' ')}`,
  ]
}

export interface CalDavTesterResults {
  readonly ran: number
  readonly ok: number
  readonly ignored: number
  readonly failed: number
  readonly errors: number
  /** `<dir>.<file>/<suite>/<test>` of each failure, and `<dir>.<file>` of each file whose start failed. */
  readonly failures: readonly string[]
}

export function parseResults(text: string): CalDavTesterResults {
  const count = (key: string) => Number(text.match(new RegExp(`${key}=(\\d+)`))?.[1] ?? 0)
  const failures: string[] = []
  for (const block of text.split(/^={20,}$/m).slice(1)) {
    const name = block.match(/^[\w.]*tests\.(\w+\.\S.*)$/m)?.[1]
    if (name) failures.push(name.trim())
  }
  return {
    ran: Number(text.match(/^Ran (\d+) tests/m)?.[1] ?? 0),
    ok: count('ok'),
    ignored: count('ignored'),
    failed: count('failed'),
    errors: count('errors'),
    failures,
  }
}

/** Failures not in the expected list, and expected ones that now pass. */
export function compare(results: CalDavTesterResults, expected: Readonly<Record<string, string>>) {
  const failing = new Set(results.failures)
  return {
    unexpected: results.failures.filter((f) => !(f in expected)),
    fixed: Object.keys(expected).filter((f) => !failing.has(f)),
  }
}

export async function runCalDavTester(o: CalDavTesterRun, bin = 'docker'): Promise<string> {
  try {
    return await docker(caldavtesterArgs(o), bin)
  } catch (err) {
    // testcaldav.py exits non-zero when tests fail; the report is still on stdout
    const stdout = (err as { stdout?: string }).stdout
    if (stdout) return stdout
    throw err
  }
}

/**
 * usage: node conformance/dav/caldavtester.ts [--suite main|sharing] [--files CardDAV/put.xml,…] [--port N --host H]
 *   [--work dir]
 *   [--expected conformance/dav/expected.json] [--output file]
 * Without --port it starts conformance/dav/server.ts on an ephemeral port.
 */
export async function main(argv: string[], out: Writer = process.stdout, bin = 'docker', git = 'git'): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      host: { type: 'string', default: 'host.docker.internal' },
      port: { type: 'string' },
      network: { type: 'string' },
      work: { type: 'string', default: 'conformance/work/caldavtester' },
      files: { type: 'string' },
      suite: { type: 'string', default: 'main' },
      expected: { type: 'string', default: path.join(import.meta.dirname, 'expected.json') },
      output: { type: 'string' },
    },
  })
  const { tester, pycalendar } = await fetchCalDavTester(values.work, git)
  const server = values.port ? null : await startDavServer({ host: '127.0.0.1' })
  try {
    const port = server?.port ?? Number(values.port)
    const sharing = values.suite === 'sharing'
    const config = prepare(
      tester,
      values.work,
      values.host,
      port,
      sharing ? [...FEATURES, ...SHARING_FEATURES] : FEATURES,
    )
    const files =
      values.files?.split(',') ??
      (sharing
        ? SHARING_FILES
        : [
            ...fs
              .readdirSync(path.join(config, 'tests', 'CardDAV'))
              .filter((f) => f.endsWith('.xml'))
              .sort()
              .map((f) => `CardDAV/${f}`),
            ...CALDAV_FILES,
          ])
    const text = await runCalDavTester(
      {
        tester,
        pycalendar,
        config,
        files,
        name: containerName('haraka-v4-caldavtester'),
        ...(values.network ? { network: values.network } : {}),
      },
      bin,
    )
    if (values.output) fs.writeFileSync(values.output, text)
    const results = parseResults(text)
    const expected = JSON.parse(fs.readFileSync(values.expected, 'utf8')) as Record<string, string>
    const { unexpected, fixed: passing } = compare(results, expected)
    // the main and sharing suites share expected.json: only the files this run ran can be fixed
    const ran = new Set(files.map((f) => f.replace('/', '.').replace(/\.xml$/, '')))
    const fixed = passing.filter((k) => ran.has(k.split('/')[0] as string))
    out.write(`${JSON.stringify({ ...results, failures: undefined, unexpected, fixed }, null, 1)}\n`)
    return results.ran === 0 || unexpected.length > 0 ? 1 : 0
  } finally {
    await server?.close()
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
