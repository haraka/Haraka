import type { Bed } from './bed.ts'

export interface User {
  readonly username: string
  readonly password: string
}

type Call = [string, Record<string, unknown>, string]
type Answer = [string, Record<string, any>, string]

const USING = [
  'urn:ietf:params:jmap:core',
  'urn:ietf:params:jmap:mail',
  'urn:ietf:params:jmap:submission',
  'https://harakamail.com/jmap/webmail',
]

export const basic = (u: User): string => `Basic ${Buffer.from(`${u.username}:${u.password}`, 'utf8').toString('base64')}`

export async function jmap(bed: Bed, user: User, calls: Call[]): Promise<Answer[]> {
  const res = await fetch(`${bed.url}/jmap/api`, {
    method: 'POST',
    headers: { authorization: basic(user), 'content-type': 'application/json' },
    body: JSON.stringify({ using: USING, methodCalls: calls }),
  })
  if (!res.ok) throw new Error(`JMAP ${res.status}: ${await res.text()}`)
  return ((await res.json()) as { methodResponses: Answer[] }).methodResponses
}

export async function accountId(bed: Bed, user: User): Promise<string> {
  const res = await fetch(`${bed.url}/.well-known/jmap`, { headers: { authorization: basic(user) } })
  if (!res.ok) throw new Error(`session ${res.status}`)
  return ((await res.json()) as { primaryAccounts: Record<string, string> }).primaryAccounts[
    'urn:ietf:params:jmap:mail'
  ] as string
}

export interface Mail {
  readonly subject: string
  readonly from: { name: string | null; email: string }[]
  readonly to: { name: string | null; email: string }[]
  readonly cc: { name: string | null; email: string }[]
  readonly replyTo: { name: string | null; email: string }[] | null
  readonly text: string
  readonly headers: Record<string, string>
  readonly mailboxIds: Record<string, boolean>
}

/** Every message of the account, newest first, with the named extra raw headers. */
export async function mailOf(bed: Bed, user: User, rawHeaders: string[] = []): Promise<Mail[]> {
  const id = await accountId(bed, user)
  const props = ['subject', 'from', 'to', 'cc', 'replyTo', 'textBody', 'bodyValues', 'mailboxIds']
  const [, got] = (await jmap(bed, user, [
    ['Email/query', { accountId: id, sort: [{ property: 'receivedAt', isAscending: false }] }, 'q'],
    [
      'Email/get',
      {
        accountId: id,
        '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
        properties: [...props, ...rawHeaders.map((h) => `header:${h}:asText`)],
        fetchTextBodyValues: true,
      },
      'g',
    ],
  ])) as [Answer, Answer]
  return (got[1].list ?? []).map((e: Record<string, any>) => ({
    subject: e.subject,
    from: e.from ?? [],
    to: e.to ?? [],
    cc: e.cc ?? [],
    replyTo: e.replyTo ?? null,
    text: (e.textBody ?? []).map((p: { partId: string }) => e.bodyValues?.[p.partId]?.value ?? '').join('\n'),
    headers: Object.fromEntries(rawHeaders.map((h) => [h, e[`header:${h}:asText`] as string])),
    mailboxIds: e.mailboxIds,
  }))
}

/** Waits until `n` messages are in the account. */
export async function waitForMail(bed: Bed, user: User, n = 1, rawHeaders: string[] = []): Promise<Mail[]> {
  for (let i = 0; i < 100; i++) {
    const mail = await mailOf(bed, user, rawHeaders)
    if (mail.length >= n) return mail
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`no ${n} message(s) arrived for ${user.username}`)
}

/** The message with `subject` once it is in the account, or undefined after `ms`. */
export async function waitForSubject(bed: Bed, user: User, subject: string, ms = 4000): Promise<Mail | undefined> {
  for (let waited = 0; waited < ms; waited += 100) {
    const found = (await mailOf(bed, user)).find((m) => m.subject === subject)
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return undefined
}
