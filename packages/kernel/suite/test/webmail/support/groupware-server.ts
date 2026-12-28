import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { clockServiceRef, type Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { JmapClient } from '../../../src/webmail/jmap/client.ts'

export const USER = { username: 'alice@cal.test', password: 'alice-cal-password' }
export const BOB = { username: 'bob@cal.test', password: 'bob-cal-password' }

export interface GroupwareServer {
  readonly url: string
  /** The server's clock (calendar indexing and CalendarAlerts read it); `freeze` stops it at `at`. */
  readonly clock: { now(): number; freeze(at: number): void }
  /** A client signed in with HTTP Basic (alice unless told), connected. */
  client(user?: { readonly username: string; readonly password: string }): Promise<JmapClient>
  close(): Promise<void>
}

const FILES: Readonly<Record<string, string>> = {
  services: 'store\nauth\njmap\ndav\nmcp\n',
  'dav.ini': '[main]\nallow_insecure=true\n',
  'mcp.ini': '[main]\nenabled=true\n',
  'store.ini': '[main]\ndriver=memory\nblob=memory\nsearch=none\n[sharing]\ndirectory_book=false\n',
  'http.ini': '[main]\nhost=127.0.0.1\nport=0\n',
  'jmap.ini': '[main]\nallow_insecure=true\n',
  'log.ini': '[main]\nlevel=warn\n',
  me: 'mail.cal.test\n',
  'accounts.json': JSON.stringify({
    domains: ['cal.test'],
    accounts: [
      { login: USER.username, password: USER.password },
      { login: BOB.username, password: BOB.password },
    ],
  }),
}

/**
 * The real server with the store, haraka-suite/auth, haraka-suite/jmap (JMAP Calendars and Contacts on the in-memory
 * groupware store), haraka-suite/dav (the scheduler: iTIP between local accounts) and haraka-suite/mcp (an OAuth resource, so apps can be connected), on an OS-chosen port. Its temp directory goes on close.
 */
export async function startGroupware(opts: { readonly jmapIni?: string } = {}): Promise<GroupwareServer> {
  let frozen: number | null = null
  const clock = {
    now: () => frozen ?? Date.now(),
    monotonic: () => performance.now(),
    freeze: (at: number) => {
      frozen = at
    },
  }
  const root = await mkdtemp(path.join(tmpdir(), 'webmail-gw-'))
  try {
    const dir = path.join(root, 'config')
    await import('node:fs/promises').then((fs) => fs.mkdir(dir))
    for (const [name, text] of Object.entries({ ...FILES, 'jmap.ini': `${FILES['jmap.ini']}${opts.jmapIni ?? ''}` }))
      await writeFile(path.join(dir, name), text)
    await writeFile(
      path.join(dir, 'auth.ini'),
      `[main]\nplaintext_without_tls=true\nscrypt_cost=10\n[directory]\npath=${root}/directory.sqlite\n[bootstrap]\naccounts=config/accounts.json\n`,
    )
    const server: Server = await createServer({ config: { dir }, services: [{ ref: clockServiceRef, impl: clock }] })
    await server.listen()
    const url = `http://127.0.0.1:${server.http?.port}`
    return {
      url,
      clock,
      client: async (user = USER) => {
        const auth = `Basic ${Buffer.from(`${user.username}:${user.password}`).toString('base64')}`
        const c = new JmapClient({ sessionUrl: `${url}/.well-known/jmap`, headers: () => ({ authorization: auth }) })
        await c.connect()
        return c
      },
      close: async () => {
        await server.close()
        await rm(root, { recursive: true, force: true })
      },
    }
  } catch (err) {
    await rm(root, { recursive: true, force: true })
    throw err
  }
}
