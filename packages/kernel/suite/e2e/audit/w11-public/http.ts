import { type Page, request as playwrightRequest, test } from '@playwright/test'
import net from 'node:net'
import { sendMail } from '../../../test/admin-ui/support/smtp.ts'

export interface Credentials {
  readonly username: string
  readonly password: string
}

export const basic = (u: Credentials): string =>
  `Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}`

/** A free loopback port: bound and released, so the server can be told to listen on it. */
export function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo
      s.close(() => resolve(port))
    })
  })
}

/** An operator API call (HTTP Basic is accepted by the server beside the cookie session). */
export async function operator(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  credentials: Credentials = { username: 'admin@suite.test', password: 'admin-dev-password' },
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method,
    headers: { authorization: basic(credentials), 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

let counter = 0
export const unique = (prefix: string): string =>
  `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 4)}`

/** A fresh plain account, made through the operator API. */
export async function newUser(base: string, prefix: string): Promise<Credentials> {
  const username = `${unique(prefix)}@suite.test`
  const password = 'plain-user-password-1'
  const res = await operator(base, 'POST', '/api/v1/directory/principals', {
    name: username,
    emails: [username],
    password,
  })
  if (res.status !== 201) throw new Error(`creating ${username}: ${res.status} ${await res.text()}`)
  return { username, password }
}

/** One post to a list as alice, over the suite's submission port (plain: the suite allows PLAIN in the clear). */
export async function submit(
  port: number,
  to: string,
  lines: readonly string[],
  from = 'alice@suite.test',
): Promise<void> {
  await sendMail({
    port,
    from,
    to: [to],
    auth: { username: 'alice@suite.test', password: 'alice-dev-password' },
    data: [...lines, '.'].join('\r\n'),
  })
}

interface JmapMail {
  readonly subject: string
  readonly text: string
  readonly headers: Readonly<Record<string, string>>
}

/** The messages in a user's mailbox, with the headers asked for, through JMAP with HTTP Basic. */
export async function mailbox(base: string, user: Credentials, headers: readonly string[] = []): Promise<JmapMail[]> {
  const auth = { authorization: basic(user), 'content-type': 'application/json' }
  const session = (await (await fetch(`${base}/.well-known/jmap`, { headers: auth })).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail']
  const props = headers.map((h) => `header:${h}:asRaw`)
  const res = await fetch(`${base}/jmap/api`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/query', { accountId, sort: [{ property: 'receivedAt', isAscending: false }], limit: 50 }, 'q'],
        [
          'Email/get',
          {
            accountId,
            '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
            properties: ['subject', 'bodyValues', 'textBody', ...props],
            fetchTextBodyValues: true,
          },
          'g',
        ],
      ],
    }),
  })
  const answer = (await res.json()) as { methodResponses: [string, { list?: Record<string, unknown>[] }, string][] }
  const list = answer.methodResponses.find((r) => r[0] === 'Email/get')?.[1].list ?? []
  return list.map((m) => ({
    subject: String(m.subject ?? ''),
    text: Object.values((m.bodyValues ?? {}) as Record<string, { value: string }>)
      .map((v) => v.value)
      .join('\n'),
    headers: Object.fromEntries(headers.map((h) => [h, String(m[`header:${h}:asRaw`] ?? '').trim()])),
  }))
}

/** Waits for a message in `user`'s mailbox whose subject matches; returns it. */
export async function waitForMail(
  base: string,
  user: Credentials,
  subject: RegExp,
  headers: readonly string[] = [],
  /** Mail already seen (its text): a repeat of the same request must wait for its own. */
  seen: ReadonlySet<string> = new Set(),
): Promise<JmapMail> {
  const deadline = Date.now() + 30_000
  for (;;) {
    const found = (await mailbox(base, user, headers)).find((m) => subject.test(m.subject) && !seen.has(m.text))
    if (found) return found
    if (Date.now() > deadline) throw new Error(`no mail matching ${subject} for ${user.username}`)
    await new Promise((r) => setTimeout(r, 250))
  }
}

/** The path and query of a link in a mail: the mail names the configured public origin, the test talks to the server it started. */
export const local = (link: string): string => {
  const u = new URL(link)
  return `${u.pathname}${u.search}`
}

/** A signed-in cookie for the request context: the session cookie is Secure and a plain-http context does not send it. */
export async function signInCookie(base: string, user: Credentials): Promise<{ cookie: string; csrf: string }> {
  const api = await playwrightRequest.newContext({ baseURL: base })
  try {
    const res = await api.post('/auth/login', { data: user })
    const { csrfToken } = (await res.json()) as { csrfToken: string }
    return { cookie: (res.headers()['set-cookie'] ?? '').split(';')[0] as string, csrf: csrfToken }
  } finally {
    await api.dispose()
  }
}

export type { Page }

/** With W11_EVIDENCE set to a directory, saves a screenshot there: what a bug looked like when the test found it. */
export async function evidence(page: Page, id: string): Promise<void> {
  const dir = process.env.W11_EVIDENCE
  if (dir) await page.screenshot({ path: `${dir}/${id}-${test.info().project.name}.png`, fullPage: false })
}
