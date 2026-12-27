import { ALICE, type Suite } from './suite.ts'

export interface Stored {
  readonly boxes: string[]
  readonly keywords: string[]
}

/** What the server stores for alice's mail now, by subject: the folder names and the keywords. A destroyed message is absent. */
export async function stored(suite: Suite): Promise<Record<string, Stored>> {
  const session = (await (
    await fetch(`${suite.base}/.well-known/jmap`, {
      headers: { authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}` },
    })
  ).json()) as { primaryAccounts: Record<string, string> }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
  const answers = await suite.call([
    ['Email/query', { accountId, limit: 500 }, 'q'],
    [
      'Email/get',
      {
        accountId,
        '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
        properties: ['subject', 'mailboxIds', 'keywords'],
      },
      'g',
    ],
    ['Mailbox/get', { accountId, properties: ['name'] }, 'b'],
  ])
  const emails = answers[1]?.[1] ?? {}
  const boxes = answers[2]?.[1] ?? {}
  const names = new Map<string, string>((boxes.list as { id: string; name: string }[]).map((b) => [b.id, b.name]))
  const out: Record<string, Stored> = {}
  for (const e of emails.list as {
    subject: string
    mailboxIds: Record<string, true>
    keywords: Record<string, true>
  }[])
    out[e.subject] = {
      boxes: Object.keys(e.mailboxIds).map((id) => names.get(id) ?? id),
      keywords: Object.keys(e.keywords).sort(),
    }
  return out
}
