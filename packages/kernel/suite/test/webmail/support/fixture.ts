import { JmapClient } from '../../../src/webmail/jmap/client.ts'
import { cookieFetch, serve } from './http.ts'
import { JmapFake, seed } from './jmap-fake.ts'

export interface Fixture {
  readonly fake: JmapFake
  readonly url: string
  readonly fetch: typeof fetch
  readonly client: JmapClient
  close(): Promise<void>
}

/** A fake JMAP server on an ephemeral port, signed in as alice, with `count` seeded messages. */
export async function fixture(
  count = 30,
  opts: { maxCallsInRequest?: number; vacation?: boolean; quota?: number | false; maxDelayedSend?: number } = {},
): Promise<Fixture> {
  const fake = new JmapFake({
    users: [
      { username: 'alice@example.com', password: 'alice-password', name: 'Alice Example' },
      { username: 'bob@example.net', password: 'bob-password', name: 'Bob Builder' },
      { username: 'carol@example.org', password: 'carol-password', name: 'Carol', totp: '123456' },
    ],
    ...opts,
  })
  seed(fake, 'alice@example.com', count, Date.parse('2026-11-28T12:00:00Z'))
  const server = await serve((req) => fake.handle(req))
  const f = cookieFetch()
  const login = await f(`${server.url}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice@example.com', password: 'alice-password' }),
  })
  const { csrfToken } = (await login.json()) as { csrfToken: string }
  const client = new JmapClient({
    sessionUrl: `${server.url}/.well-known/jmap`,
    fetch: f,
    headers: () => ({ 'x-csrf-token': csrfToken }),
  })
  await client.connect()
  return {
    fake,
    url: server.url,
    fetch: f,
    client,
    close: async () => {
      fake.close()
      await server.close()
    },
  }
}
