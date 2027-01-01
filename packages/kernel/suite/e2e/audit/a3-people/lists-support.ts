import { expect } from '@playwright/test'
import { ApiClient } from '../../../src/admin-ui/api.ts'
import { AuthClient } from '../../../src/admin-ui/auth.ts'
import { DirectoryApi } from '../../../src/admin-ui/directory.ts'
import { ListsApi } from '../../../src/admin-ui/lists.ts'
import { addressText } from '../../../src/admin-ui/queue.ts'
import { ServerApi } from '../../../src/admin-ui/server-api.ts'
import { cookieFetch } from '../../../test/admin-ui/support/http.ts'
import { type Mailbox, OPERATOR, type Received, url } from './support.ts'

/** The archive's name for the month a post made now lands in; the server runs on the real clock, in UTC. */
export const archiveMonth = () =>
  new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })

type Call = [string, Record<string, unknown>, string]

/** The raw header values of the messages of `box` (JMAP `asRaw` reads headers `Mailbox.messages` cannot, e.g. Return-Path). */
export async function withHeaders(
  box: Mailbox,
  headers: readonly string[],
  account?: string,
): Promise<(Pick<Received, 'id' | 'subject' | 'text'> & { raw: Record<string, string | null> })[]> {
  const accountId = account ?? (await box.session()).primary
  const [, query] = (
    await box.call([['Email/query', { accountId, sort: [{ property: 'receivedAt', isAscending: false }] }, 'q']])
  )[0] as Call
  const ids = (query.ids ?? []) as string[]
  if (ids.length === 0) return []
  const [, got] = (
    await box.call([
      [
        'Email/get',
        {
          accountId,
          ids,
          properties: ['subject', 'bodyValues', 'textBody', ...headers.map((h) => `header:${h}:asRaw`)],
          fetchTextBodyValues: true,
        },
        'g',
      ],
    ])
  )[0] as Call
  return ((got.list ?? []) as Record<string, unknown>[]).map((m) => ({
    id: m.id as string,
    subject: (m.subject ?? '') as string,
    text: Object.values((m.bodyValues ?? {}) as Record<string, { value: string }>)
      .map((v) => v.value)
      .join('\n'),
    raw: Object.fromEntries(
      headers.map((h) => {
        const v = m[`header:${h}:asRaw`]
        return [h, typeof v === 'string' ? v.trim() : null]
      }),
    ),
  }))
}

/** One message of `box` by subject, with its raw `headers`, once it has arrived. */
export async function arrived(box: Mailbox, subject: string, headers: readonly string[]) {
  const find = async () => (await withHeaders(box, headers)).find((m) => m.subject === subject)
  await expect
    .poll(async () => (await find()) !== undefined, { message: `a message "${subject}" arrives`, timeout: 20_000 })
    .toBe(true)
  return (await find()) as NonNullable<Awaited<ReturnType<typeof find>>>
}

/** Directory, lists and queue clients of the operator on the server at `base`. */
export async function clientsAt(base: string) {
  const f = cookieFetch(base)
  const auth = new AuthClient(`${base}/auth`, f)
  await auth.login(OPERATOR)
  const api = new ApiClient({ base: `${base}/api/v1`, csrf: auth.csrf, fetch: f })
  const server = new ServerApi(api)
  return { directory: new DirectoryApi(api), lists: new ListsApi(api, server), server }
}

/** The envelope sender of the copy queued for `rcpt`: a list's copy carries its VERP bounce address there. */
export async function queuedFrom(rcpt: string): Promise<string> {
  const { server } = await clientsAt(url())
  let from = ''
  await expect
    .poll(async () => (from = addressText((await server.queue({ rcpt })).items[0]?.mailFrom)), {
      message: `a copy for ${rcpt} is queued`,
      timeout: 20_000,
    })
    .not.toBe('')
  return from
}
