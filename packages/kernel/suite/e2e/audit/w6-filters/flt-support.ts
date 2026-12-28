import net from 'node:net'
import { expect, type Locator, type Page, test } from '@playwright/test'

export const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }
const basic = `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}`

type Obj = Record<string, unknown>

/** One JMAP call as alice (HTTP Basic, which the suite accepts): for the state a test starts from and for what a delivery did. */
export async function jmap<T = Obj>(method: string, args: Obj, using: string[] = []): Promise<T> {
  const base = process.env.FILTERS_SUITE_URL as string
  const session = (await (await fetch(`${base}/.well-known/jmap`, { headers: { authorization: basic } })).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
  const res = await fetch(`${base}/jmap/api`, {
    method: 'POST',
    headers: { authorization: basic, 'content-type': 'application/json' },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', ...using],
      methodCalls: [[method, { accountId, ...args }, 'a']],
    }),
  })
  const answer = (await res.json()) as { methodResponses?: [string, Obj, string][] }
  const [name, body] = (answer.methodResponses?.[0] ?? ['error', answer]) as [string, Obj]
  if (name === 'error') throw new Error(`${method}: ${JSON.stringify(body)}`)
  return body as T
}

const SIEVE = ['urn:ietf:params:jmap:sieve']

export interface Script {
  id: string
  name: string | null
  isActive: boolean
  blobId: string
}

export const scripts = async (): Promise<Script[]> =>
  (await jmap<{ list: Script[] }>('SieveScript/get', { ids: null }, SIEVE)).list

/** Blob text of a script, as the account downloads it. */
export async function scriptText(script: Script): Promise<string> {
  const base = process.env.FILTERS_SUITE_URL as string
  const session = (await (await fetch(`${base}/.well-known/jmap`, { headers: { authorization: basic } })).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
  const res = await fetch(`${base}/jmap/download/${accountId}/${script.blobId}/s.sieve?accept=application/sieve`, {
    headers: { authorization: basic },
  })
  return res.text()
}

/** Creates a script as the account would (through JMAP) and turns it on when asked. */
export async function putScript(name: string, source: string, activate: boolean): Promise<string> {
  const base = process.env.FILTERS_SUITE_URL as string
  const session = (await (await fetch(`${base}/.well-known/jmap`, { headers: { authorization: basic } })).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
  const up = await fetch(`${base}/jmap/upload/${accountId}/`, {
    method: 'POST',
    headers: { authorization: basic, 'content-type': 'application/sieve' },
    body: source,
  })
  const { blobId } = (await up.json()) as { blobId: string }
  const res = await jmap<{ created?: Record<string, { id: string }>; notCreated?: Obj }>(
    'SieveScript/set',
    { create: { s: { name, blobId } }, ...(activate ? { onSuccessActivateScript: '#s' } : {}) },
    SIEVE,
  )
  const id = res.created?.s?.id
  if (id === undefined) throw new Error(`putScript ${name}: ${JSON.stringify(res.notCreated)}`)
  return id
}

/** Every script gone, so a test starts with the account's first visit to Filters. */
export async function resetFilters(): Promise<void> {
  await jmap('SieveScript/set', { onSuccessDeactivateScript: true }, SIEVE)
  const ids = (await scripts()).map((s) => s.id)
  if (ids.length > 0) await jmap('SieveScript/set', { destroy: ids }, SIEVE)
}

const bobBasic = `Basic ${Buffer.from('bob@suite.test:bob-dev-password').toString('base64')}`

/** How many messages with this subject bob's account holds (bob has no filters). */
export async function bobCount(subject: string): Promise<number> {
  const base = process.env.FILTERS_SUITE_URL as string
  const session = (await (
    await fetch(`${base}/.well-known/jmap`, { headers: { authorization: bobBasic } })
  ).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
  const res = await fetch(`${base}/jmap/api`, {
    method: 'POST',
    headers: { authorization: bobBasic, 'content-type': 'application/json' },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [['Email/query', { accountId, filter: { subject } }, 'a']],
    }),
  })
  const { methodResponses } = (await res.json()) as { methodResponses: [string, { ids?: string[] }, string][] }
  return (methodResponses[0]?.[1].ids ?? []).length
}

export const BOB = { user: 'bob@suite.test', password: 'bob-dev-password' }

export interface Mail {
  readonly subject: string
  readonly from?: string
  readonly to?: string
  readonly cc?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly text?: string
  /** A text attachment of this many bytes (multipart/mixed). */
  readonly attachment?: number
  /** Pads the body to this many bytes. */
  readonly size?: number
  readonly envelopeFrom?: string
  readonly rcpt?: string
  /** Sends as this account over an authenticated session (the sender then counts as verified). */
  readonly auth?: { readonly user: string; readonly password: string }
}

export function build(mail: Mail): string {
  const to = mail.to ?? 'alice@suite.test'
  const head = [
    `From: ${mail.from ?? 'Carol <carol@example.org>'}`,
    `To: ${to}`,
    ...(mail.cc ? [`Cc: ${mail.cc}`] : []),
    `Subject: ${mail.subject}`,
    `Date: Sun, 27 Dec 2026 12:00:00 +0000`,
    `Message-ID: <${Math.random().toString(36).slice(2)}@sender.example>`,
    ...Object.entries(mail.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
  ]
  const text = mail.text ?? 'Please pay.'
  const pad = mail.size ? `\r\n${'x'.repeat(Math.max(0, mail.size - text.length))}` : ''
  if (mail.attachment === undefined) return `${head.join('\r\n')}\r\n\r\n${text}${pad}\r\n`
  const b = 'audit-boundary'
  return [
    ...head,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${b}"`,
    '',
    `--${b}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    text,
    `--${b}`,
    'Content-Type: text/plain; name="report.txt"',
    'Content-Disposition: attachment; filename="report.txt"',
    '',
    'a'.repeat(mail.attachment),
    `--${b}--`,
    '',
  ].join('\r\n')
}

/** One message over SMTP, as a remote sender would send it. Returns the server's reply to the end of DATA. */
export async function smtp(mail: Mail): Promise<string> {
  const socket = net.connect(Number(process.env.FILTERS_SMTP_PORT), '127.0.0.1')
  socket.setEncoding('utf8')
  let buf = ''
  const reply = () =>
    new Promise<string>((resolve) => {
      const check = () => {
        const m = /^(?:\d{3}-[^\n]*\n)*\d{3} [^\n]*\n/.exec(buf)
        if (!m) return
        buf = buf.slice(m[0].length)
        socket.off('data', on)
        resolve(m[0])
      }
      const on = (d: string) => {
        buf += d
        check()
      }
      socket.on('data', on)
      check()
    })
  const send = async (line: string) => {
    socket.write(`${line}\r\n`)
    return reply()
  }
  await reply()
  await send('EHLO sender.example')
  if (mail.auth) {
    const plain = Buffer.from(`\0${mail.auth.user}\0${mail.auth.password}`).toString('base64')
    expect(await send(`AUTH PLAIN ${plain}`)).toMatch(/^235 /)
  }
  await send(`MAIL FROM:<${mail.envelopeFrom ?? mail.auth?.user ?? 'carol@example.org'}>`)
  const rcpt = await send(`RCPT TO:<${mail.rcpt ?? mail.to ?? 'alice@suite.test'}>`)
  expect(rcpt).toMatch(/^250 /)
  await send('DATA')
  const end = await send(`${build(mail).replace(/\r\n\./g, '\r\n..')}.`)
  await send('QUIT')
  socket.destroy()
  return end
}

export interface Delivered {
  readonly id: string
  readonly folders: string[]
  readonly keywords: string[]
}

async function mailboxNames(): Promise<Map<string, string>> {
  const { list } = await jmap<{ list: { id: string; name: string; role: string | null }[] }>('Mailbox/get', {
    ids: null,
    properties: ['name', 'role'],
  })
  return new Map(list.map((m) => [m.id, m.role === 'inbox' ? 'INBOX' : m.name]))
}

/** Every stored copy of the message with exactly this subject (a filing into two folders makes two): where and with which flags. */
export async function findMail(subject: string): Promise<Delivered | null> {
  const q = await jmap<{ ids: string[] }>('Email/query', { filter: { subject } })
  if (q.ids.length === 0) return null
  const { list } = await jmap<{
    list: { id: string; subject: string; mailboxIds: Record<string, true>; keywords: Record<string, true> }[]
  }>('Email/get', { ids: q.ids, properties: ['subject', 'mailboxIds', 'keywords'] })
  const mails = list.filter((m) => m.subject === subject)
  if (mails.length === 0) return null
  const names = await mailboxNames()
  return {
    id: (mails[0] as { id: string }).id,
    folders: [...new Set(mails.flatMap((m) => Object.keys(m.mailboxIds).map((id) => names.get(id) ?? id)))].sort(),
    keywords: [...new Set(mails.flatMap((m) => Object.keys(m.keywords ?? {})))].sort(),
  }
}

/** Waits until the message is stored, then says where and with which flags. */
export async function delivered(subject: string): Promise<Delivered> {
  let found: Delivered | null = null
  await expect.poll(async () => (found = await findMail(subject)), { timeout: 20_000 }).not.toBeNull()
  return found as unknown as Delivered
}

/**
 * Sends the message, then a plain one after it (its subject matches no rule), and waits for that one: a message that
 * is still absent by then was not delivered.
 */
export async function neverDelivered(mail: Mail): Promise<void> {
  await smtp(mail)
  const after = tag('sentinel')
  await smtp({ subject: after, rcpt: mail.rcpt, to: mail.to })
  await delivered(after)
  expect(await findMail(mail.subject)).toBeNull()
}

/** The mail Haraka sent on (forwards, replies, bounces): the in-memory queue the setup shows. */
export async function sentOn(): Promise<{ from: string | { address: string }; rcpts: unknown[]; body: string }[]> {
  return (await (await fetch(process.env.AUDIT_QUEUE_URL as string)).json()) as never
}

export function watch(page: Page): { errors: string[]; failed: string[] } {
  const errors: string[] = []
  const failed: string[] = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error' && !/401/.test(m.text()) && !/404/.test(m.text())) errors.push(m.text())
  })
  page.on('response', (r) => {
    // this server has no admin UI: the webmail's probe for its address is a 404 here
    if (r.status() >= 400 && r.status() !== 401 && !r.url().endsWith('/admin/config.json'))
      failed.push(`${r.status()} ${r.request().method()} ${r.url()}`)
  })
  page.on('requestfailed', (r) => {
    if (!r.url().includes('/eventsource')) failed.push(`${r.method()} ${r.url()}: ${r.failure()?.errorText}`)
  })
  return { errors, failed }
}

/**
 * WebKit sends no Secure cookie over plain http, and suiteLogin's workaround (a route that re-fetches every request)
 * loses the body of a Blob upload, so a rule could never be saved there. The sign-in is made outside the page and its
 * cookie is stored without the Secure flag, which WebKit then sends.
 */
export async function login(page: Page, browserName = 'chromium'): Promise<void> {
  if (browserName !== 'webkit') {
    const { suiteLogin } = await import('../../webmail/phone.ts')
    return suiteLogin(page, browserName, ALICE)
  }
  const base = process.env.FILTERS_SUITE_URL as string
  const res = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(ALICE),
  })
  await page.context().addCookies(
    res.headers.getSetCookie().map((c) => {
      const [name, ...value] = (c.split(';')[0] as string).split('=')
      return { name: name as string, value: value.join('='), url: base, secure: false }
    }),
  )
  await page.goto('/webmail/')
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

export async function openFilters(page: Page, browserName = 'chromium'): Promise<void> {
  await login(page, browserName)
  await page.goto('/webmail/#/settings/filters')
}

export const rulesForm = (page: Page): Locator => page.getByRole('form', { name: 'Filter rules' })
export const ruleCard = (page: Page, n: number): Locator => rulesForm(page).getByRole('group', { name: `Rule ${n}` })
export const status = (page: Page): Locator => page.getByRole('status')

/** Gives every condition a value: the form refuses a rule whose value is empty. */
export async function fillValues(page: Page, value = 'x'): Promise<void> {
  for (const field of await rulesForm(page).getByLabel('Value', { exact: true }).all()) await field.fill(value)
}
export const scriptTable = (page: Page): Locator => page.getByRole('table', { name: 'Filter scripts' })

export async function save(page: Page): Promise<void> {
  await rulesForm(page).getByRole('button', { name: 'Save and turn on' }).click()
  await expect(status(page).filter({ hasText: 'Saving: done' })).toBeVisible()
}

/** With `AUDIT_EVIDENCE_DIR` set, a screenshot of the page named after the bug is written there. */
export async function evidence(page: Page, bug: string): Promise<void> {
  const dir = process.env.AUDIT_EVIDENCE_DIR
  if (dir !== undefined) await page.screenshot({ path: `${dir}/${bug}.png`, scale: 'css' })
}

export interface Cond {
  kind: 'from' | 'to' | 'subject' | 'custom' | 'attachment' | 'size'
  op?: 'is' | 'contains' | 'over' | 'under'
  value?: string
  header?: string
  kb?: number
}
export interface Act {
  kind: 'move' | 'read' | 'flag' | 'redirect' | 'discard'
  folder?: string
  address?: string
  copy?: boolean
}
export interface RuleSpec {
  name?: string
  enabled?: boolean
  match?: 'all' | 'any'
  conditions: Cond[]
  actions: Act[]
  stop?: boolean
}

/** Makes the rules in the editor (the way a person does) and saves them. */
export async function makeRules(page: Page, specs: RuleSpec[]): Promise<void> {
  const form = rulesForm(page)
  for (const [i, spec] of specs.entries()) {
    await form.getByRole('button', { name: 'Add rule' }).click()
    const rule = ruleCard(page, i + 1)
    if (spec.name !== undefined) await rule.getByLabel('Rule name', { exact: true }).fill(spec.name)
    if (spec.enabled === false) await rule.getByRole('checkbox', { name: 'On' }).uncheck()
    if (spec.match) await rule.getByLabel('Match', { exact: true }).selectOption(spec.match)
    if (spec.conditions.length === 0) await rule.getByRole('button', { name: 'Remove condition' }).click()
    for (const [j, c] of spec.conditions.entries()) {
      if (j > 0) await rule.getByRole('button', { name: 'Add condition' }).click()
      const row = rule.locator('.condition').nth(j)
      await row.getByLabel('Condition', { exact: true }).selectOption(c.kind)
      if (c.header !== undefined) await row.getByLabel('Header name', { exact: true }).fill(c.header)
      if (c.op !== undefined) await row.getByLabel('Comparison', { exact: true }).selectOption(c.op)
      if (c.value !== undefined) await row.getByLabel('Value', { exact: true }).fill(c.value)
      if (c.kb !== undefined) await row.getByLabel('Size in KB', { exact: true }).fill(String(c.kb))
    }
    for (const [j, a] of spec.actions.entries()) {
      if (j > 0) await rule.getByRole('button', { name: 'Add action' }).click()
      const row = rule.locator('.action').nth(j)
      await row.getByLabel('Action', { exact: true }).selectOption(a.kind)
      if (a.folder !== undefined) await row.getByLabel('Folder', { exact: true }).selectOption(a.folder)
      if (a.address !== undefined) await row.getByLabel('Forward address', { exact: true }).fill(a.address)
      if (a.copy === false) await row.getByRole('checkbox', { name: 'Keep a copy' }).uncheck()
    }
    if (spec.conditions.length === 0 && spec.actions.length === 0) continue
    if (spec.actions.length === 0) await rule.getByRole('button', { name: 'Remove action' }).click()
    if (spec.stop === false) await rule.getByRole('checkbox', { name: 'Stop here when this rule matches' }).uncheck()
  }
  await save(page)
}

let tagSeq = 0
/** A subject no other test's mail shares. */
export const tag = (label: string): string => `${label} ${Date.now().toString(36)}${++tagSeq}`

export { expect, test }
