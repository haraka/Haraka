import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { createDAVClient } from 'tsdav'
import {
  localCert,
  localEnvFile,
  MAILPIT,
  message,
  ports,
  repo,
  sendMail,
  type Logins,
  logins,
  type Target,
  target,
  trustLocalCert,
  advertisedPorts,
  writeConfig,
} from './lib.ts'

const run = promisify(execFile)
const TAILSCALE = process.env.TAILSCALE ?? '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

const USAGE = `npm run dev:clients [-- --tailnet] [-- --no-mailpit]

Runs examples/clients for real mail, calendar and contacts clients (docs/guide/real-clients.md). It binds loopback with
a certificate from a local CA; the passwords it generates at the first start are in .work/clients*/logins.json.
  --tailnet     bind this Mac's Tailscale addresses with its Tailscale certificate, for clients on other devices
  --no-mailpit  do not start Mailpit (outbound mail then waits in the queue)`

const say = (line: string): void => {
  process.stdout.write(`[clients] ${line}\n`)
}

function fail(why: string): never {
  process.stderr.write(`[clients] ${why}\n`)
  process.exit(1)
}

type TailscaleStatus = { BackendState?: string; Self?: { DNSName?: string; TailscaleIPs?: string[] } }

async function tailscaleStatus(): Promise<TailscaleStatus> {
  return JSON.parse((await run(TAILSCALE, ['status', '--json'])).stdout)
}

/** The `local.env` lines for this Mac, when Tailscale answers. */
async function localEnvHint(): Promise<string> {
  const self = (await tailscaleStatus().catch(() => ({}) as TailscaleStatus)).Self
  if (!self?.DNSName || !self.TailscaleIPs) return ''
  return (
    `\nFrom tailscale status, ${path.relative(process.cwd(), localEnvFile)} would be:\n` +
    `HARAKA_CLIENTS_HOST=${self.DNSName.replace(/\.$/, '')}\nHARAKA_CLIENTS_ADDRS=${self.TailscaleIPs.join(',')}`
  )
}

/** Tailscale is up, this Mac has the configured name and addresses, and the HTTPS certificate is current. */
async function tailscaleCert(t: Target): Promise<void> {
  let status: TailscaleStatus
  try {
    status = await tailscaleStatus()
  } catch (err) {
    fail(`cannot run ${TAILSCALE} status: ${(err as Error).message}`)
  }
  if (status.BackendState !== 'Running')
    fail(`Tailscale is ${status.BackendState ?? 'not running'}: connect it, or run without --tailnet`)
  const name = status.Self?.DNSName?.replace(/\.$/, '')
  if (name !== t.host) fail(`this Mac is ${name} on the tailnet; HARAKA_CLIENTS_HOST is ${t.host}`)
  const mine = status.Self?.TailscaleIPs ?? []
  const missing = t.addrs.split(',').filter((ip) => !mine.includes(ip.trim()))
  if (missing.length)
    fail(`HARAKA_CLIENTS_ADDRS has ${missing.join(', ')}, which this Mac does not have (it has ${mine.join(', ')})`)
  fs.mkdirSync(path.dirname(t.certFile), { recursive: true })
  try {
    // tailscale keeps the certificate cached and renews it when due
    await run(TAILSCALE, ['cert', '--cert-file', t.certFile, '--key-file', t.keyFile, t.host])
  } catch (err) {
    fail(
      `tailscale cert failed: ${(err as { stderr?: string }).stderr || (err as Error).message}\n` +
        'Turn on HTTPS Certificates at https://login.tailscale.com/admin/dns',
    )
  }
  say(`certificate for ${t.host} in ${path.relative(repo, t.certFile)}`)
}

async function docker(args: string[]): Promise<string> {
  return (await run('docker', args)).stdout.trim()
}

/** Mailpit (MIT) catches every message for another domain: SMTP 127.0.0.1:58525, UI 127.0.0.1:58825. */
async function mailpit(): Promise<void> {
  try {
    const state = await docker(['inspect', '-f', '{{.State.Running}}', MAILPIT.container]).catch(() => 'absent')
    if (state === 'false') await docker(['start', MAILPIT.container])
    if (state === 'absent')
      await docker([
        'run',
        '-d',
        '--name',
        MAILPIT.container,
        '-p',
        `127.0.0.1:${MAILPIT.smtp}:1025`,
        '-p',
        `127.0.0.1:${MAILPIT.ui}:8025`,
        'axllent/mailpit',
      ])
  } catch (err) {
    return say(`Mailpit not started (${(err as Error).message.split('\n')[0]}); outbound mail stays queued`)
  }
  // the port sits in macOS's ephemeral range: another process may hold it and hide Docker's forward
  const banner = await mailpitBanner()
  if (/Mailpit/.test(banner)) say(`Mailpit on 127.0.0.1:${MAILPIT.smtp} (docker container ${MAILPIT.container})`)
  else say(`127.0.0.1:${MAILPIT.smtp} is not Mailpit (${banner || 'no answer'}); outbound mail will fail`)
}

async function mailpitBanner(): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const line = await new Promise<string>((resolve) => {
      const socket = net.connect(MAILPIT.smtp, '127.0.0.1')
      socket.setEncoding('utf8')
      socket.once('data', (d: string) => {
        socket.destroy()
        resolve(d.trim())
      })
      socket.once('error', () => resolve(''))
      socket.once('close', () => resolve(''))
    })
    if (line) return line
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return ''
}

const LISTENING = 'listening: '

/** Calls `ready` once when the output carries `listening: `, which may arrive split across chunks. */
export function watchListening(ready: () => void): (chunk: string) => void {
  let tail: string | null = ''
  return (chunk) => {
    if (tail === null) return
    const text = tail + chunk
    if (text.includes(LISTENING)) {
      tail = null
      ready()
    } else tail = text.slice(-(LISTENING.length - 1))
  }
}

/** The server as `haraka -c <dir>`; its output goes to the terminal and to the log file. */
function startServer(t: Target, env: Record<string, string>): Promise<ReturnType<typeof spawn>> {
  fs.mkdirSync(t.work, { recursive: true })
  const log = fs.createWriteStream(t.logFile, { flags: 'a' })
  const child = spawn(process.execPath, [path.join(repo, 'packages/kernel/suite/src/cli.ts'), '-c', t.configDir], {
    cwd: repo,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return new Promise((resolve, reject) => {
    const watch = watchListening(() => resolve(child))
    const onData = (chunk: Buffer) => {
      process.stdout.write(chunk)
      log.write(chunk)
      watch(chunk.toString())
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', (code) => {
      log.end()
      reject(new Error(`the server exited (${code}); see ${t.logFile}`))
    })
  })
}

// biome-ignore lint/suspicious/noExplicitAny: admin API answers, read loosely
type Json = Record<string, any>

async function api(t: Target, token: string, method: string, p: string, body?: unknown): Promise<Json> {
  const res = await fetch(`${t.base}/api/v1${p}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${await res.text()}`)
  return res.status === 204 ? {} : ((await res.json()) as Json)
}

const ics = (uid: string, lines: string[]) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Haraka//clients example//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    ...lines,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')
const day = (offset: number, hhmm: string) => {
  const d = new Date(Date.now() + offset * 86_400_000)
  return `${d.toISOString().slice(0, 10).replaceAll('-', '')}T${hhmm}00Z`
}

/**
 * First start only (no support@ yet): the shared support@ account both users work in, a few events and contacts for
 * alice, and some mail to reply to, move and flag.
 */
async function seed(t: Target, users: Logins): Promise<void> {
  const login = await fetch(`${t.base}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: users.operator.user, password: users.operator.pass }),
  })
  const { access_token: token } = (await login.json()) as Json
  if ((await api(t, token, 'GET', '/directory/principals?search=support%40suite.test')).items.length > 0) return
  const helpdesk = await api(t, token, 'POST', '/directory/principals', {
    kind: 'group',
    name: 'helpdesk@suite.test',
    emails: ['helpdesk@suite.test'],
    displayName: 'Helpdesk',
  })
  const members: string[] = []
  for (const u of [users.alice, users.bob])
    members.push((await api(t, token, 'GET', `/directory/principals?search=${encodeURIComponent(u.user)}`)).items[0].id)
  await api(t, token, 'PATCH', `/directory/principals/${helpdesk.id}`, { members })
  const support = await api(t, token, 'POST', '/directory/principals', {
    kind: 'shared',
    name: 'support@suite.test',
    emails: ['support@suite.test'],
    displayName: 'Support',
  })
  await api(t, token, 'PUT', `/accounts/${support.account}/shares/helpdesk@suite.test`, {
    rights: { mailbox: 'lrswipkte' },
    send: 'as',
  })
  say('created support@suite.test (shared; alice and bob through the helpdesk group, send as)')

  const dav = await createDAVClient({
    serverUrl: `${t.base}/dav/`,
    credentials: { username: users.alice.user, password: users.alice.pass },
    authMethod: 'Basic',
    defaultAccountType: 'caldav',
  })
  const [calendar] = await dav.fetchCalendars()
  if (calendar) {
    await dav.createCalendarObject({
      calendar,
      filename: 'standup.ics',
      iCalString: ics('standup@clients.test', [
        `DTSTART:${day(1, '1400')}`,
        `DTEND:${day(1, '1415')}`,
        'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR',
        'SUMMARY:Team standup',
        `DTSTAMP:${day(0, '0000')}`,
      ]),
    })
    await dav.createCalendarObject({
      calendar,
      filename: 'dentist.ics',
      iCalString: ics('dentist@clients.test', [
        `DTSTART:${day(3, '1600')}`,
        `DTEND:${day(3, '1700')}`,
        'SUMMARY:Dentist',
        'LOCATION:Main Street 12',
        `DTSTAMP:${day(0, '0000')}`,
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'DESCRIPTION:Dentist',
        'TRIGGER:-PT30M',
        'END:VALARM',
      ]),
    })
  }
  const carddav = await createDAVClient({
    serverUrl: `${t.base}/dav/`,
    credentials: { username: users.alice.user, password: users.alice.pass },
    authMethod: 'Basic',
    defaultAccountType: 'carddav',
  })
  const books = await carddav.fetchAddressBooks()
  const book = books.find((b) => !b.url.endsWith('/directory/'))
  if (book) {
    for (const [uid, fn, n, email, tel] of [
      ['carol@clients.test', 'Carol Danvers', 'Danvers;Carol;;;', 'carol@example.test', '+1 555 0100'],
      ['dave@clients.test', 'Dave Lister', 'Lister;Dave;;;', 'dave@example.test', '+44 20 7946 0000'],
    ] as const) {
      await carddav.createVCard({
        addressBook: book,
        filename: `${uid.split('@')[0]}.vcf`,
        vCardString: [
          'BEGIN:VCARD',
          'VERSION:3.0',
          `UID:${uid}`,
          `FN:${fn}`,
          `N:${n}`,
          `EMAIL;TYPE=INTERNET:${email}`,
          `TEL;TYPE=CELL:${tel}`,
          'END:VCARD',
          '',
        ].join('\r\n'),
      })
    }
  }
  say('added two events and two contacts for alice')

  await sendMail(t, {
    from: users.bob.user,
    to: [users.alice.user],
    login: users.bob,
    raw: message({
      from: `Bob <${users.bob.user}>`,
      to: `Alice <${users.alice.user}>`,
      subject: 'Welcome to Haraka v4 (with an attachment)',
      extra: 'Content-Type: multipart/mixed; boundary="b1"',
      body: [
        '--b1',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Hi Alice, the notes are attached. Reply, flag, move or delete this one.',
        '--b1',
        'Content-Type: text/plain; name="notes.txt"',
        'Content-Disposition: attachment; filename="notes.txt"',
        '',
        'Meeting notes: nothing decided.',
        '--b1--',
      ].join('\r\n'),
    }),
  })
  // distinct arrival times: clients break INTERNALDATE ties in different orders
  await new Promise((resolve) => setTimeout(resolve, 2000))
  await sendMail(t, {
    from: 'carol@example.test',
    to: [users.alice.user, 'support@suite.test'],
    port: ports.mx,
    raw: message({
      from: 'Carol Danvers <carol@example.test>',
      to: 'Support <support@suite.test>',
      subject: 'My printer is on fire',
      body: 'Please help. A reply goes out to Mailpit.',
    }),
  })
  say('delivered two messages to alice (one also to support@)')
}

function urls(t: Target, users: Logins, mail: ReturnType<typeof advertisedPorts>): string {
  const b = t.base
  const lines = [
    '',
    `Haraka v4 for real clients (${t.mode === 'local' ? `LOCAL: loopback, CA ${path.relative(process.cwd(), t.caFile)}` : `Tailscale ${t.addrs}`})`,
    '',
    `  Webmail         ${b}/webmail/      ${users.alice.user} / ${users.alice.pass}, ${users.bob.user} / ${users.bob.pass}`,
    `  Admin           ${b}/admin/        ${users.operator.user} / ${users.operator.pass}`,
    `  Apple profile   ${b}/mobileconfig?email=alice@suite.test`,
    `                  ${b}/mobileconfig?email=bob@suite.test`,
    `  CalDAV/CardDAV  ${b}/dav/          (DAVx5: "Login with URL and user name")`,
    `  JMAP session    ${b}/.well-known/jmap`,
    `  Thunderbird     ${b}/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=alice@suite.test`,
    `  IMAP            ${t.host}:${mail.imaps}  SSL/TLS, normal password, login = full address`,
    `  SMTP            ${t.host}:${mail.submissions} SSL/TLS, or :${mail.submission} STARTTLS; same login`,
    `  POP3            ${t.host}:${mail.pop3s}  SSL/TLS`,
    `  ManageSieve     ${t.host}:${mail.managesieve}  STARTTLS`,
    `  Shared account  support@suite.test (alice and bob; the webmail From menu, IMAP "Other Users")`,
    `  Mailpit         http://127.0.0.1:${MAILPIT.ui}/   (every message to another domain)`,
    `  Inject inbound  swaks --server 127.0.0.1:${ports.mx} --from you@example.test --to alice@suite.test`,
    `  Log file        ${path.relative(process.cwd(), t.logFile)}`,
    '  Checklist       docs/guide/real-clients.md',
    '',
    mail.imaps === 993
      ? 'Standard ports are on (pf redirect to the 58xxx listeners; examples/clients/standard-ports.sh off undoes it).'
      : 'iOS Mail syncs IMAPS only on port 993: run examples/clients/standard-ports.sh on (sudo), restart this, reinstall the profile.',
    '',
  ]
  return lines.join('\n')
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { tailnet: { type: 'boolean' }, 'no-mailpit': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  })
  if (values.help) return void process.stdout.write(`${USAGE}\n`)
  let t: Target
  try {
    t = target(values.tailnet !== true)
  } catch (err) {
    fail(`${(err as Error).message}${await localEnvHint()}`)
  }
  let users: Logins
  try {
    users = logins(t)
  } catch (err) {
    fail((err as Error).message)
  }
  writeConfig(t, users)
  if (t.mode === 'local') localCert(t)
  else await tailscaleCert(t)
  if (!values['no-mailpit']) await mailpit()
  const mail = advertisedPorts(t)
  // the Apple profile and Thunderbird's file carry these (autoconfig.ini through HARAKA_* overrides)
  const env: Record<string, string> = {
    HARAKA_AUTOCONFIG__IMAP__PORT: String(mail.imaps),
    HARAKA_AUTOCONFIG__SUBMISSION__PORT: String(mail.submissions),
    HARAKA_AUTOCONFIG__SUBMISSION_STARTTLS__PORT: String(mail.submission),
    HARAKA_AUTOCONFIG__POP3__PORT: String(mail.pop3s),
  }
  const child = await startServer(t, env).catch((err: Error) => fail(err.message))
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal))
  child.removeAllListeners('exit')
  child.once('exit', (code) => process.exit(code ?? 0))
  trustLocalCert(t)
  await seed(t, users).catch((err: Error) => say(`seeding failed: ${err.message}`))
  process.stdout.write(urls(t, users, mail))
}

if (import.meta.main) await main()
