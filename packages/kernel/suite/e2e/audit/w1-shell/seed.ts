import type { Suite } from './suite.ts'

const basic = (u: { username: string; password: string }) =>
  `Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}`

/** alice's JMAP account id on this suite. */
export async function accountOf(suite: Suite, user = { username: 'alice@suite.test', password: 'alice-dev-password' }) {
  const session = (await (
    await fetch(`${suite.base}/.well-known/jmap`, { headers: { authorization: basic(user) } })
  ).json()) as { primaryAccounts: Record<string, string> }
  return session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
}

/** Sets keywords on messages (`{ id: { $draft: true } }`) through JMAP, since a seeded message gets only $seen and $flagged. */
export async function setKeywords(suite: Suite, byId: Record<string, Record<string, boolean>>): Promise<void> {
  const accountId = await accountOf(suite)
  const update: Record<string, Record<string, true | null>> = {}
  for (const [id, keywords] of Object.entries(byId))
    update[id] = Object.fromEntries(Object.entries(keywords).map(([k, on]) => [`keywords/${k}`, on ? true : null]))
  const [first] = await suite.call([['Email/set', { accountId, update }, 's']])
  const [name, res] = first ?? (['missing', {}, ''] as [string, Record<string, never>, string])
  if (name !== 'Email/set' || Object.keys((res as { notUpdated?: object }).notUpdated ?? {}).length > 0)
    throw new Error(`keywords failed: ${JSON.stringify(res)}`)
}

/** What the server stores: the mailbox names and keywords of every message of alice, by subject. */
export async function serverMail(suite: Suite): Promise<Record<string, { boxes: string[]; keywords: string[] }>> {
  const accountId = await accountOf(suite)
  const boxes = await suite.boxes()
  const names = new Map(Object.entries(boxes).map(([name, id]) => [id, name]))
  const [, [, got]] = (await suite.call([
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
  ])) as [
    unknown,
    [string, { list: { subject: string; mailboxIds: Record<string, true>; keywords: Record<string, true> }[] }],
  ]
  const out: Record<string, { boxes: string[]; keywords: string[] }> = {}
  for (const e of got.list)
    out[e.subject] = {
      boxes: Object.keys(e.mailboxIds).map((id) => names.get(id) ?? id),
      keywords: Object.keys(e.keywords),
    }
  return out
}
