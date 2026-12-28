import { readdirSync, readFileSync } from 'node:fs'
import { connect } from 'node:net'
import path from 'node:path'
import { expect, type Page, test as base } from '@playwright/test'
import { suiteLogin } from '../../webmail/phone.ts'
import { PASSWORD } from './users.ts'

export { expect }

export interface User {
  readonly username: string
  readonly password: string
}

export const userOf = (name: string): User => ({ username: `${name}@suite.test`, password: PASSWORD })
export const env = (name: string): string => process.env[name] as string
export const smimeFile = (name: string): string => path.join(env('AUDIT_SMIME_DIR'), name)
export const P12_PASSWORD = 'p12-pass'

/** The console errors, page errors and failed requests of a test; the test fails at its end if any is left. */
export interface Watch {
  /** Forget what matches: the test made it happen on purpose. */
  allow(pattern: RegExp): void
}

export const test = base.extend<{ watch: Watch }>({
  watch: [
    async ({ page }, use) => {
      const seen: string[] = []
      const allowed: RegExp[] = [
        // the session probe before sign-in
        /Failed to load resource: the server responded with a status of 401/,
        /\/auth\/session/,
        // Playwright's trace snapshots inject script into the sandboxed message frame
        /Blocked script execution in 'about:srcdoc'/,
        // WebKit reports a fetch that a navigation cut off as a page error
        /pageerror: .*\/jmap\/(?:api|eventsource).* due to access control checks/,
        // WebKit's sign-in helper aborts the endless push stream
        /eventsource.*Blocked by Web Inspector/,
      ]
      page.on('pageerror', (e) => seen.push(`pageerror: ${e.message}`))
      page.on('console', (m) => {
        if (m.type() === 'error') seen.push(`console: ${m.text()} ${m.location().url}`)
      })
      page.on('requestfailed', (r) => {
        // a navigation or a closed page cancels the push stream and pending fetches (WebKit says 'cancelled')
        if (!['net::ERR_ABORTED', 'cancelled'].includes(r.failure()?.errorText ?? ''))
          seen.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`)
      })
      page.on('response', (r) => {
        if (r.status() >= 400) seen.push(`response ${r.status()}: ${r.url()}`)
      })
      await use({ allow: (p) => void allowed.push(p) })
      const unexpected = seen.filter((s) => !allowed.some((a) => a.test(s)))
      expect(unexpected, 'console errors and failed requests').toEqual([])
    },
    { auto: true },
  ],
})

export async function signIn(page: Page, browserName: string, user: User, hash = ''): Promise<void> {
  await suiteLogin(page, browserName, user, hash)
}

const basic = (u: User) => `Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}`

const USING = [
  'urn:ietf:params:jmap:core',
  'urn:ietf:params:jmap:mail',
  'urn:ietf:params:jmap:submission',
  'urn:ietf:params:jmap:contacts',
  'https://www.fastmail.com/dev/maskedemail',
]

type Call = [string, Record<string, unknown>, string]
type JmapResponse = [string, Record<string, unknown>, string]

/** One JMAP request as `user` (HTTP Basic). The account id is added to every call. */
export async function jmap(user: User, calls: readonly Call[]): Promise<[JmapResponse, ...JmapResponse[]]> {
  const base = env('AUDIT_SUITE_URL')
  const session = (await (
    await fetch(`${base}/.well-known/jmap`, { headers: { authorization: basic(user) } })
  ).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
  const res = await fetch(`${base}/jmap/api`, {
    method: 'POST',
    headers: { authorization: basic(user), 'content-type': 'application/json' },
    body: JSON.stringify({
      using: USING,
      methodCalls: calls.map(([name, args, id]) => [name, { accountId, ...args }, id]),
    }),
  })
  if (!res.ok) throw new Error(`JMAP ${res.status}: ${await res.text()}`)
  return ((await res.json()) as { methodResponses: [JmapResponse, ...JmapResponse[]] }).methodResponses
}

export async function mailboxId(user: User, role: string): Promise<string> {
  const [[, got]] = (await jmap(user, [['Mailbox/get', { properties: ['role'] }, 'm']])) as [JmapResponse]
  const list = got.list as { id: string; role: string | null }[]
  const found = list.find((m) => m.role === role)
  if (found === undefined) throw new Error(`no ${role} mailbox`)
  return found.id
}

/** Puts a message file into the user's Inbox, unread, as if it had just arrived. */
export async function importEml(user: User, file: string, receivedAt = new Date()): Promise<string> {
  return (await importMessage(user, file, receivedAt)).id
}

/** Like `importEml`, with the subject made unique when `unique` is set: accounts that several tests share group equal subjects into one conversation. */
export async function importMessage(
  user: User,
  file: string,
  receivedAt = new Date(),
  unique = false,
): Promise<{ id: string; subject: string }> {
  const source = readFileSync(smimeFile(file), 'latin1')
  const original = /^Subject: (.*)$/m.exec(source)?.[1] ?? ''
  const subject = unique ? `${original} ${Math.random().toString(36).slice(2, 7)}` : original
  const body = unique
    ? source
        .replace(`Subject: ${original}`, `Subject: ${subject}`)
        .replace(/^Message-ID: <([^>]*)@/m, (_, id: string) => `Message-ID: <${id}-${subject.slice(-5)}@`)
    : source
  const base = env('AUDIT_SUITE_URL')
  const session = (await (
    await fetch(`${base}/.well-known/jmap`, { headers: { authorization: basic(user) } })
  ).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
  const up = (await (
    await fetch(`${base}/jmap/upload/${accountId}/`, {
      method: 'POST',
      headers: { authorization: basic(user), 'content-type': 'message/rfc822' },
      body: Buffer.from(body, 'latin1'),
    })
  ).json()) as { blobId: string }
  const inbox = await mailboxId(user, 'inbox')
  const [[, res]] = (await jmap(user, [
    [
      'Email/import',
      {
        emails: {
          e: {
            blobId: up.blobId,
            mailboxIds: { [inbox]: true },
            keywords: {},
            receivedAt: receivedAt.toISOString().replace(/\.\d+Z$/, 'Z'),
          },
        },
      },
      'i',
    ],
  ])) as [JmapResponse]
  const created = (res.created as Record<string, { id: string }> | undefined)?.e
  if (created === undefined) throw new Error(`import failed: ${JSON.stringify(res)}`)
  return { id: created.id, subject }
}

/** The subjects in a folder of the account, newest first. */
export async function subjectsIn(user: User, role: string): Promise<string[]> {
  const box = await mailboxId(user, role)
  const [, [, got]] = (await jmap(user, [
    ['Email/query', { filter: { inMailbox: box }, sort: [{ property: 'receivedAt', isAscending: false }] }, 'q'],
    ['Email/get', { '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: ['subject'] }, 'g'],
  ])) as [JmapResponse, JmapResponse]
  return (got.list as { subject: string }[]).map((e) => e.subject)
}

export interface Smtp {
  /** Reply lines to RCPT TO, one per recipient; the first line of the reply to DATA end when accepted. */
  rcpt: string[]
  data: string | null
}

/** Delivers a message to the MX listener as another server would, over a plain socket. */
export async function smtpSend(o: {
  from: string
  to: string[]
  subject: string
  body?: string
  contentType?: string
}): Promise<Smtp> {
  const port = Number(env('AUDIT_SMTP_PORT'))
  const message = [
    `From: Sender <${o.from}>`,
    `To: ${o.to.join(', ')}`,
    `Subject: ${o.subject}`,
    `Message-ID: <${Math.random().toString(36).slice(2)}@sender.example>`,
    `Date: ${new Date().toUTCString()}`,
    ...(o.contentType ? ['MIME-Version: 1.0', `Content-Type: ${o.contentType}`] : []),
    '',
    o.body ?? 'Hello from outside.',
    '',
  ].join('\r\n')
  const socket = connect(port, '127.0.0.1')
  let buffer = ''
  const waiters: ((line: string) => void)[] = []
  socket.setEncoding('latin1')
  socket.on('data', (chunk: string) => {
    buffer += chunk
    for (;;) {
      const m = /^(\d{3}) [^\r\n]*\r\n|^\d{3}-[^\r\n]*\r\n/.exec(buffer)
      if (m === null) return
      buffer = buffer.slice(m[0].length)
      if (m[1] !== undefined) waiters.shift()?.(m[0].trim())
    }
  })
  const reply = () => new Promise<string>((resolve) => waiters.push(resolve))
  const say = async (line: string): Promise<string> => {
    const r = reply()
    socket.write(`${line}\r\n`)
    return r
  }
  const result: Smtp = { rcpt: [], data: null }
  try {
    await reply()
    await say('EHLO sender.example')
    await say(`MAIL FROM:<${o.from}>`)
    let accepted = 0
    for (const to of o.to) {
      const r = await say(`RCPT TO:<${to}>`)
      result.rcpt.push(r)
      if (r.startsWith('250')) accepted++
    }
    if (accepted > 0) {
      const go = await say('DATA')
      if (go.startsWith('354')) result.data = await say(`${message.replace(/^\./gm, '..')}\r\n.`)
    }
    await say('QUIT')
  } finally {
    socket.destroy()
  }
  return result
}

export interface Outbound {
  readonly from: string
  readonly rcpt: string[]
  readonly raw: string
}

/** What the smarthost received so far. */
export function outbound(): Outbound[] {
  const dir = env('AUDIT_SINK_DIR')
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const envelope = JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as { from: string; rcpt: string[] }
      return { ...envelope, raw: readFileSync(path.join(dir, f.replace(/\.json$/, '.eml')), 'latin1') }
    })
}

/** A password-protected account page's own rows of the inbox list. */
export const rows = (page: Page) => page.locator('.row:not(.placeholder)')

/** Opens compose and returns it. */
export async function composer(page: Page) {
  await page.locator('button[title="Compose (c)"]:visible, .compose-btn:visible').first().click()
  return page.getByRole('region', { name: 'Compose' })
}

export const OPERATOR: User = { username: 'admin@suite.test', password: 'admin-dev-password' }

/** The operator's admin API, signed in the way the admin UI does (the session cookie is Secure, so it is sent by hand). */
export async function operatorApi(method: string, route: string, body?: unknown): Promise<globalThis.Response> {
  const base = env('AUDIT_SUITE_URL')
  const login = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(OPERATOR),
  })
  const { csrfToken } = (await login.json()) as { csrfToken: string }
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string
  return fetch(`${base}/api/v1/${route}`, {
    method,
    headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

/** A user in a domain whose masked addresses the operator turned off. */
export async function userWithoutMasked(): Promise<User> {
  const stamp = Date.now().toString(36)
  const domain = `nomask${stamp}.test`
  const put = await operatorApi('PUT', `directory/domains/${domain}`, {
    kind: 'local',
    tenant: null,
    maskedEmail: false,
  })
  expect(put.status, await put.text()).toBeLessThan(300)
  const username = `person@${domain}`
  const made = await operatorApi('POST', 'directory/principals', {
    name: username,
    emails: [username],
    password: PASSWORD,
  })
  expect(made.status, await made.text()).toBe(201)
  return { username, password: PASSWORD }
}

export const EVIDENCE = '/Users/matt/Dev/research/haraka-e2e-audit-2026/evidence/w8-masked'

/** Runs the check that a known bug breaks; when it fails, the page is saved as the bug's evidence before the failure goes on. */
export async function evidenceIfFails(page: Page, bug: string, check: () => Promise<void>): Promise<void> {
  try {
    await check()
  } catch (err) {
    await page.screenshot({ path: path.join(EVIDENCE, `${bug}.png`), fullPage: true })
    throw err
  }
}

/** Settings → S/MIME: import the user's own `.p12`; the key stays unlocked. */
export async function importOwn(page: Page, name: string, passphrase = `${name} passphrase`): Promise<void> {
  await page.goto('/webmail/#/settings/smime')
  const form = page.getByRole('form', { name: 'Import a certificate' })
  await form.getByLabel('File', { exact: true }).setInputFiles(smimeFile(`${name}.p12`))
  await form.getByLabel('File password').fill(P12_PASSWORD)
  await form.getByLabel('Passphrase for this browser').fill(passphrase)
  await form.getByRole('button', { name: 'Import' }).click()
  await expect(form).toContainText(`Imported the certificate for ${name}@suite.test`)
}

/** Settings → S/MIME: trust the test authority. */
export async function trustRoot(page: Page): Promise<void> {
  await page.goto('/webmail/#/settings/smime')
  await page.getByLabel('Certificate to trust').setInputFiles(smimeFile('root.pem'))
  await expect(page.getByRole('region', { name: 'Other certificates' })).toContainText('Test S/MIME Root')
}

/** Opens a message of the inbox by its subject (the list follows pushes in Chromium; WebKit reloads). */
export async function openMessage(page: Page, subject: string): Promise<void> {
  await page.goto('/webmail/#/')
  await rows(page).filter({ hasText: subject }).click({ timeout: 30_000 })
}

export const banner = (page: Page) => page.locator('.message.expanded .smime-banner')

/** The From options that carry the person's own certificate: the primary address, not an alias or a shared account. */
export async function useOwnAddress(page: Page, own: string): Promise<void> {
  const from = page.getByRole('region', { name: 'Compose' }).getByLabel('From')
  if (!(await from.isVisible())) return
  const option = from.locator('option').filter({ hasText: own }).filter({ hasNotText: 'alias-' }).first()
  await from.selectOption((await option.getAttribute('value')) as string)
}

export const BLOCKED_EVENTS = /eventsource.*Blocked by Web Inspector/
