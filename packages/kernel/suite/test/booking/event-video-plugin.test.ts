import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { clockServiceRef, type Server } from 'haraka'
import { createServer } from 'haraka-suite'

/**
 * The published haraka-plugin-jitsi serves an event's meeting as it serves a booking's, unchanged. It runs only where
 * a checkout of the plugin is at HARAKA_JITSI_PLUGIN (a directory with its index.js, lib/ and package.json): the
 * sources are copied to a temp directory whose `haraka` resolves to this repository, and never committed.
 */
const PLUGIN = process.env.HARAKA_JITSI_PLUGIN
const HARAKA = fileURLToPath(new URL('../../../haraka', import.meta.url))

const ALICE = { username: 'alice@cal.test', password: 'alice-cal-password' }
const BOB = { username: 'bob@cal.test', password: 'bob-cal-password' }
// Monday 2 March 2026, 06:00 UTC
const NOW = Date.UTC(2026, 2, 2, 6, 0)
const CALENDARS = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']
const SECRET = 'jitsi-test-secret'
const BASE_URL = 'https://meet.jitsi.test'

// biome-ignore lint/suspicious/noExplicitAny: tests walk JMAP JSON responses freely
type Json = Record<string, any>

const basic = (u: { username: string; password: string }) =>
  `Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}`

const claimsOf = (url: string) => {
  const jwt = new URL(url).searchParams.get('jwt') as string
  const [h, b, s] = jwt.split('.') as [string, string, string]
  const mac = createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')
  assert.equal(s, mac, 'the token is signed with the shared secret')
  return JSON.parse(Buffer.from(b, 'base64url').toString()) as Json
}

describe('haraka-plugin-jitsi, unchanged, serves the meeting of an event', { skip: PLUGIN === undefined }, () => {
  let root: string
  let server: Server
  let url: string
  let accountId: string
  const now = { value: NOW }

  const jmap = async (calls: unknown[][]) => {
    const res = await fetch(`${url}/jmap/api`, {
      method: 'POST',
      headers: { authorization: basic(ALICE), 'content-type': 'application/json' },
      body: JSON.stringify({
        using: CALENDARS,
        methodCalls: calls.map(([n, a], i) => [n, { accountId, ...(a as Json) }, `c${i}`]),
      }),
    })
    assert.equal(res.status, 200)
    return ((await res.json()) as Json).methodResponses.map((r: Json[]) => r[1]) as Json[]
  }
  const signIn = async (user: typeof ALICE) => {
    const res = await fetch(`${url}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(user),
    })
    return res.headers.get('set-cookie')?.split(';')[0] as string
  }

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'event-video-jitsi-'))
    const copy = path.join(root, 'plugin')
    await mkdir(path.join(copy, 'node_modules'), { recursive: true })
    await symlink(HARAKA, path.join(copy, 'node_modules', 'haraka'))
    for (const f of ['index.js', 'lib', 'package.json'])
      await cp(path.join(PLUGIN as string, f), path.join(copy, f), { recursive: true })
    const jitsi = ((await import(path.join(copy, 'index.js'))) as { default: never }).default
    const dir = path.join(root, 'config')
    const assets = path.join(root, 'webmail')
    await mkdir(dir)
    await mkdir(assets)
    await writeFile(path.join(assets, 'index.html'), '<!doctype html><title>webmail</title>')
    await writeFile(path.join(assets, 'book.html'), '<!doctype html><title>book</title>')
    const files: Record<string, string> = {
      services: 'store\nauth\njmap\ndav\nwebmail\n',
      'dav.ini': '[main]\nallow_insecure=true\n',
      'store.ini': '[main]\ndriver=memory\nblob=memory\nsearch=none\n[sharing]\ndirectory_book=false\n',
      'http.ini': '[main]\nhost=127.0.0.1\nport=0\n',
      'jmap.ini': '[main]\nallow_insecure=true\n[booking]\nper_ip=0\nper_page=0\n',
      'webmail.ini': `[main]\nassets=${assets}\n`,
      'queue.ini': `[main]\ndir=${path.join(root, 'queue')}\nfsync=false\n`,
      'log.ini': '[main]\nlevel=warn\n',
      'jitsi.ini': `[main]\nmode=self-hosted\nbase_url=${BASE_URL}\napp_id=haraka\napp_secret=${SECRET}\n`,
      plugins: 'jitsi\n',
      me: 'mail.cal.test\n',
      'accounts.json': JSON.stringify({
        domains: ['cal.test'],
        accounts: [
          { login: ALICE.username, password: ALICE.password },
          { login: BOB.username, password: BOB.password },
        ],
      }),
      'auth.ini': `[main]\nplaintext_without_tls=true\nscrypt_cost=10\n[directory]\npath=${root}/directory.sqlite\n[bootstrap]\naccounts=config/accounts.json\n`,
    }
    for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), body)
    const clock = { now: () => now.value, monotonic: () => performance.now() }
    server = await createServer({
      config: { dir },
      log: { sinks: [{ format: 'json', write: () => {} }], level: 'warn' },
      services: [{ ref: clockServiceRef, impl: clock }],
      plugins: [jitsi],
    })
    await server.listen()
    url = `http://127.0.0.1:${server.http?.port}`
    const session = (await (
      await fetch(`${url}/jmap/session`, { headers: { authorization: basic(ALICE) } })
    ).json()) as Json
    accountId = session.primaryAccounts['https://harakamail.com/jmap/booking']
    assert.equal(session.capabilities['https://harakamail.com/jmap/booking'].videoProvider, 'jitsi')
    assert.equal(session.capabilities['https://harakamail.com/jmap/booking'].videoCalls, true)
  })
  after(async () => {
    await server?.close()
    if (root) await rm(root, { recursive: true, force: true })
  })

  it('makes a meeting for the event, and a guest and the host join its room with their own rights', async () => {
    const cal = ((await jmap([['Calendar/get', { properties: ['id', 'isDefault'] }]]))[0] as Json).list[0]
    const made = (
      await jmap([
        [
          'CalendarEvent/set',
          {
            sendSchedulingMessages: true,
            create: {
              e: {
                calendarIds: { [cal.id]: true },
                title: 'Planning',
                start: '2026-03-02T09:00:00',
                timeZone: 'Etc/UTC',
                duration: 'PT30M',
                participants: {
                  vera: {
                    '@type': 'Participant',
                    email: 'vera@remote.test',
                    calendarAddress: 'mailto:vera@remote.test',
                    roles: { attendee: true },
                  },
                },
              },
            },
          },
        ],
      ])
    )[0] as Json
    assert.ok(made.created.e, JSON.stringify(made))
    const host = new URL(made.created.e.virtualLocations.video.uri).pathname
    assert.match(host, /^\/book\/ev\/h\//)
    const guest = host.replace('/h/', '/j/')
    now.value = Date.UTC(2026, 2, 2, 8, 50)
    const guestJoin = await fetch(`${url}${guest}`, { redirect: 'manual' })
    assert.equal(guestJoin.status, 302)
    const guestUrl = guestJoin.headers.get('location') as string
    assert.match(guestUrl, new RegExp(`^${BASE_URL}/ev-[A-Za-z0-9_-]{22}\\?jwt=`))
    const guestClaims = claimsOf(guestUrl)
    assert.equal(guestClaims.context.user.moderator, false)
    const hostJoin = await fetch(`${url}${host}`, { headers: { cookie: await signIn(ALICE) }, redirect: 'manual' })
    assert.equal(hostJoin.status, 302)
    const hostUrl = hostJoin.headers.get('location') as string
    const hostClaims = claimsOf(hostUrl)
    assert.equal(hostClaims.context.user.moderator, true)
    assert.equal(hostClaims.room, guestClaims.room, 'both meet in one room')
    const outsider = await fetch(`${url}${host}`, { headers: { cookie: await signIn(BOB) }, redirect: 'manual' })
    assert.equal(outsider.status, 403)
  })
})
