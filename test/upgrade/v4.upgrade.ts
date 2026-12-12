import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'node:test'
import { SCHEMA_VERSION as DIRECTORY_SCHEMA } from '#suite/auth/directory/schema'
import { SCHEMA_VERSION as STORE_SCHEMA } from '#suite/store-sqlite/schema'
import { type Sink, startSink } from '../../conformance/outbound/sink.ts'
import { tmpDir } from '../support/tmp.ts'
import {
  basic,
  CHECKOUT_BIN,
  env,
  ephemeralPorts,
  eventually,
  exec,
  LineClient,
  npmInstall,
  publishedEnv,
  registryProblem,
  request,
  type Running,
  rfc5322,
  smtpSend,
  startServer,
  type Tls,
} from './lib.ts'

/**
 * The previous v4 release (haraka-suite@next on npm) writes a quickstart install and fills it through its public
 * interfaces; this checkout then runs on the same config and data. Run: npm run test:upgrade
 */

const DOMAIN = 'example.test'
const HOST = `mail.${DOMAIN}`
const READY = /listening: [^\n]*\n/
interface User {
  readonly user: string
  readonly pass: string
}
const ADMIN: User = { user: `admin@${DOMAIN}`, pass: 'admin-password-upgrade-1' }
const ALICE: User = { user: `alice@${DOMAIN}`, pass: 'alice-password-upgrade-1' }
const BOB: User = { user: `bob@${DOMAIN}`, pass: 'bob-password-upgrade-1' }
const USERS = [ADMIN, ALICE, BOB]
const REMOTE = 'someone@remote.test'
const ATTACHMENT = randomBytes(48 * 1024)
const SIEVE =
  'require ["fileinto", "mailbox"];\r\nif header :contains "subject" "invoice" { fileinto :create "Invoices"; }\r\n'
const EVENT = { title: 'Upgrade review', start: '2027-01-15T10:00:00', timeZone: 'Europe/London', duration: 'PT1H' }
const CARD = { name: { full: 'Carol Contact' }, emails: { e1: { address: 'carol@remote.test' } } }

const listOf = <T>(response: Record<string, unknown> | undefined): T[] => (response?.list ?? []) as T[]

const work = tmpDir('upgrade-v4')
const root = path.join(work, 'install')
const problem = await registryProblem(work)

describe('upgrade from the previous v4 release', { skip: problem, timeout: 180_000 }, () => {
  let release = ''
  let bin = ''
  let server: Running | undefined
  let tlsOpts: Tls
  let sink: Sink
  /** The sink defers every recipient while true. */
  let defer = true
  let appPassword = ''
  let listId = ''
  let queued: QueueItem
  let seeded: Snapshot

  const http = () => server?.ports.http as number
  const api = (method: string, pathname: string, body?: unknown, auth = basic(ADMIN.user, ADMIN.pass)) =>
    request(
      http(),
      tlsOpts,
      method,
      pathname,
      { authorization: auth },
      body === undefined ? undefined : JSON.stringify(body),
    )
  const json = async (method: string, pathname: string, body?: unknown, status = 200) => {
    const r = await api(method, pathname, body)
    assert.equal(r.status, status, `${method} ${pathname}: ${r.text}`)
    return r.text ? JSON.parse(r.text) : undefined
  }

  async function jmap(u: User, calls: [string, Record<string, unknown>][]): Promise<Record<string, unknown>[]> {
    const auth = basic(u.user, u.pass)
    const s = await request(http(), tlsOpts, 'GET', '/.well-known/jmap', { authorization: auth })
    assert.equal(s.status, 200, `${u.user}: ${s.text}`)
    const session = JSON.parse(s.text) as { primaryAccounts: Record<string, string>; capabilities: object }
    const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail']
    const r = await request(
      http(),
      tlsOpts,
      'POST',
      '/jmap/api',
      { authorization: auth },
      JSON.stringify({
        using: Object.keys(session.capabilities),
        methodCalls: calls.map(([m, args], i) => [m, { accountId, ...args }, String(i)]),
      }),
    )
    assert.equal(r.status, 200, r.text)
    const responses = (JSON.parse(r.text) as { methodResponses: [string, Record<string, unknown>][] }).methodResponses
    for (const [name, args] of responses) assert.notEqual(name, 'error', JSON.stringify(args))
    return responses.map(([, args]) => args)
  }

  async function imapLogin(u: User, pass = u.pass): Promise<LineClient> {
    const c = await LineClient.connect(server?.ports.imaps as number, tlsOpts, true)
    await c.until(/^\* OK.*\r\n/m)
    assert.match(await c.imap('l', `LOGIN ${u.user} "${pass}"`), /^l OK/m, u.user)
    return c
  }

  async function sieve(u: User, commands: string[]): Promise<string[]> {
    const c = await LineClient.connect(server?.ports.managesieve as number, tlsOpts)
    const done = /^(OK|NO|BYE)[^\r]*\r\n/m
    try {
      await c.until(done)
      c.send('STARTTLS')
      assert.match(await c.until(done), /^OK/m)
      await c.starttls()
      await c.until(done)
      c.send(`AUTHENTICATE "PLAIN" "${Buffer.from(`\0${u.user}\0${u.pass}`).toString('base64')}"`)
      assert.match(await c.until(done), /^OK/m)
      const replies: string[] = []
      for (const command of commands) {
        c.send(command)
        replies.push(await c.until(done))
      }
      return replies
    } finally {
      c.close()
    }
  }

  const deliver = (to: string, subject: string, extra: { headers?: string; body?: string } = {}) =>
    smtpSend(
      server?.ports.mx as number,
      { from: 'sender@remote.test', to: [to] },
      rfc5322(
        {
          from: 'sender@remote.test',
          to,
          subject,
          messageId: `${subject.replace(/\W/g, '-')}@remote.test`,
          body: extra.body,
        },
        extra.headers,
      ),
      tlsOpts,
    )

  async function uids(u: User, mailbox: string, criteria: string): Promise<number[]> {
    const c = await imapLogin(u)
    try {
      await c.imap('s', `EXAMINE "${mailbox}"`)
      const r = await c.imap('u', `UID SEARCH ${criteria}`)
      return (/^\* SEARCH([\d ]*)\r\n/m.exec(r)?.[1] ?? '').trim().split(' ').filter(Boolean).map(Number)
    } finally {
      c.close()
    }
  }

  before(async () => {
    sink = await startSink({
      onRcpt: () => (defer ? { code: 451, lines: ['4.3.0 try again later'] } : undefined),
    })
    release = await npmInstall(path.join(work, 'release'), 'haraka-suite@next')
    bin = path.join(work, 'release', 'node_modules', '.bin', 'haraka-suite')
    const qs = await exec(
      bin,
      ['quickstart', DOMAIN, '--dir', root, '--no-doctor', '--listen', '127.0.0.1', '--password', ADMIN.pass],
      work,
      publishedEnv,
    )
    assert.equal(qs.code, 0, qs.out)
    const config = path.join(root, 'config')
    ephemeralPorts(config)
    fs.appendFileSync(path.join(config, 'outbound.ini'), `\n[relay]\nhost=127.0.0.1\nport=${sink.port}\n`)
    tlsOpts = { ca: fs.readFileSync(path.join(config, 'tls_cert.pem'), 'utf8'), servername: HOST }
  })

  after(async () => {
    await server?.stop()
    await sink?.close()
  })

  it('the previous release seeds an install', async () => {
    server = await startServer(bin, ['-c', root], publishedEnv, READY)
    const alice = await json(
      'POST',
      '/api/v1/directory/principals',
      { name: ALICE.user, emails: [ALICE.user], password: ALICE.pass },
      201,
    )
    const bob = await json(
      'POST',
      '/api/v1/directory/principals',
      { name: BOB.user, emails: [BOB.user], password: BOB.pass },
      201,
    )
    appPassword = (
      await json(
        'POST',
        `/api/v1/directory/principals/${bob.id}/app-passwords`,
        { label: 'phone', scopes: ['imap', 'http'] },
        201,
      )
    ).secret
    const team = `team@${DOMAIN}`
    listId = (
      await json(
        'POST',
        '/api/v1/directory/principals',
        { name: team, kind: 'list', emails: [team], members: [alice.id] },
        201,
      )
    ).id
    await json('PUT', `/api/v1/lists/${listId}`, { subjectPrefix: '[team]', post: 'anyone' })
    await json('PUT', `/api/v1/lists/${listId}/subscribers/${BOB.user}`, { status: 'active' }, 204)

    const [put, active] = await sieve(ALICE, [
      `PUTSCRIPT "filter" {${Buffer.byteLength(SIEVE)}+}\r\n${SIEVE}`,
      'SETACTIVE "filter"',
    ])
    assert.match(put as string, /^OK/m)
    assert.match(active as string, /^OK/m)

    for (const [to, subject, extra] of [
      [ALICE.user, 'hello alice', {}],
      [
        ALICE.user,
        'with attachment',
        {
          headers: 'MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b1"\r\n',
          body: [
            '--b1',
            'Content-Type: text/plain',
            '',
            'see the attached file',
            '--b1',
            'Content-Type: application/octet-stream; name="data.bin"',
            'Content-Disposition: attachment; filename="data.bin"',
            'Content-Transfer-Encoding: base64',
            '',
            ...(ATTACHMENT.toString('base64').match(/.{1,76}/g) as string[]),
            '--b1--',
            '',
          ].join('\r\n'),
        },
      ],
      [ALICE.user, 'invoice 1', {}],
      [BOB.user, 'hello bob', {}],
      [ADMIN.user, 'hello admin', {}],
    ] as const) {
      assert.match(await deliver(to, subject, extra), /^250 /m, subject)
    }
    await eventually('the invoice filed by Sieve', async () => (await uids(ALICE, 'Invoices', 'ALL')).length === 1)
    await eventually('alice has two messages in INBOX', async () => (await uids(ALICE, 'INBOX', 'ALL')).length === 2)

    const c = await imapLogin(ALICE)
    try {
      assert.match(await c.imap('c', 'CREATE Projects'), /^c OK/m)
      assert.match(await c.imap('s', 'SELECT INBOX'), /^s OK/m)
      assert.match(await c.imap('f', 'UID STORE 1 +FLAGS.SILENT (\\Seen \\Flagged $Label1)'), /^f OK/m)
      assert.match(await c.imap('p', 'UID COPY 2 Projects'), /^p OK/m)
      assert.match(await c.imap('t', 'SELECT Projects'), /^t OK/m)
      assert.match(await c.imap('a', 'STORE 1 +FLAGS.SILENT (\\Answered)'), /^a OK/m)
    } finally {
      c.close()
    }

    const [calendars, books] = await jmap(ALICE, [
      ['Calendar/get', {}],
      ['AddressBook/get', {}],
    ])
    const calendarId = listOf<{ id: string }>(calendars)[0]?.id as string
    const bookId = listOf<{ id: string; isDefault: boolean }>(books).find((b) => b.isDefault)?.id as string
    const [event, card] = await jmap(ALICE, [
      ['CalendarEvent/set', { create: { e: { '@type': 'Event', calendarIds: { [calendarId]: true }, ...EVENT } } }],
      [
        'ContactCard/set',
        { create: { k: { '@type': 'Card', version: '1.0', addressBookIds: { [bookId]: true }, ...CARD } } },
      ],
    ])
    assert.ok((event?.created as Record<string, unknown>)?.e, JSON.stringify(event))
    assert.ok((card?.created as Record<string, unknown>)?.k, JSON.stringify(card))

    const reply = await smtpSend(
      server.ports.submission as number,
      { from: ADMIN.user, to: [REMOTE], auth: ADMIN },
      rfc5322({ from: ADMIN.user, to: REMOTE, subject: 'waits in the queue', messageId: 'queued@example.test' }),
      tlsOpts,
    )
    assert.match(reply, /^250 /m)
    queued = await eventually('the deferred message in the queue', async () => {
      const items = await queueItems()
      return items.find((i) => i.attempts > 0)
    })
    seeded = await snapshot()
    const counts = Object.entries(seeded.imap).map(([box, lines]) => `${box.replace(/ \d+$/, '')}: ${lines.length}`)
    for (const box of [
      `${ALICE.user} INBOX: 2`,
      `${ALICE.user} Invoices: 1`,
      `${ALICE.user} Projects: 1`,
      `${BOB.user} INBOX: 1`,
      `${ADMIN.user} INBOX: 1`,
    ])
      assert.ok(counts.includes(box), `${box} in ${counts.join(', ')}`)
    assert.equal(await server.stop(), 0, server.output())
    server = undefined
  })

  interface QueueItem {
    readonly id: string
    readonly attempts: number
  }
  async function queueItems(): Promise<QueueItem[]> {
    const body = await json('GET', '/api/v1/queue')
    return body.items
  }

  interface Snapshot {
    readonly imap: Record<string, string[]>
    readonly jmap: Record<string, unknown>
  }
  /** Every mailbox of every user over IMAP (UIDVALIDITY, UID, size, flags, Message-ID) and JMAP. */
  async function snapshot(): Promise<Snapshot> {
    const imap: Record<string, string[]> = {}
    const jmapState: Record<string, unknown> = {}
    for (const u of USERS) {
      const c = await imapLogin(u)
      try {
        const list = await c.imap('l', 'LIST "" "*"')
        const boxes = [...list.matchAll(/^\* LIST \([^)]*\) (?:"."|NIL) "?([^"\r]+)"?\r\n/gm)]
          .map((m) => m[1] as string)
          .sort()
        for (const box of boxes) {
          const sel = await c.imap('s', `EXAMINE "${box}"`)
          const validity = /UIDVALIDITY (\d+)/.exec(sel)?.[1]
          const fetched = await c.imap(
            'f',
            'UID FETCH 1:* (UID RFC822.SIZE FLAGS BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])',
          )
          const lines = [...fetched.matchAll(/^\* \d+ FETCH \((.*?)\r\n(.*?)\r\n/gms)].map((m) => {
            const fields = (m[1] as string).replace(/BODY\[HEADER\.FIELDS \(MESSAGE-ID\)\] \{\d+\}/, '')
            const uid = /UID (\d+)/.exec(fields)?.[1]
            const size = /RFC822\.SIZE (\d+)/.exec(fields)?.[1]
            const flags = (/FLAGS \(([^)]*)\)/.exec(fields)?.[1] ?? '')
              .split(' ')
              .filter((f) => f && f !== '\\Recent')
              .sort()
            return `${uid} ${size} ${flags.join(',')} ${(m[2] as string).trim()}`
          })
          imap[`${u.user} ${box} ${validity}`] = lines
        }
      } finally {
        c.close()
      }
      const [mailboxes, , emails, events, cards] = await jmap(u, [
        ['Mailbox/get', { properties: ['name', 'role', 'totalEmails', 'unreadEmails'] }],
        ['Email/query', { sort: [{ property: 'receivedAt' }] }],
        [
          'Email/get',
          {
            '#ids': { resultOf: '1', name: 'Email/query', path: '/ids' },
            properties: ['blobId', 'size', 'keywords', 'mailboxIds', 'messageId', 'receivedAt'],
          },
        ],
        ['CalendarEvent/get', {}],
        ['ContactCard/get', {}],
      ])
      jmapState[u.user] = {
        mailboxes: mailboxes?.list,
        emails: emails?.list,
        events: events?.list,
        cards: cards?.list,
      }
    }
    return { imap, jmap: jmapState }
  }

  it('this checkout boots on it, its config check is clean and the schemas are current', async () => {
    const check = await exec(process.execPath, [CHECKOUT_BIN, 'config', 'check', '-c', root], work)
    assert.equal(check.code, 0, check.out)
    assert.match(check.out, /^config OK/, check.out)
    server = await startServer(process.execPath, [CHECKOUT_BIN, '-c', root], env, READY)
    const warnings = server
      .output()
      .split('\n')
      .filter((l) => /^\[(WARN|ERROR|CRIT|ALERT|EMERG)\]/.test(l))
    assert.deepEqual(warnings, [], `release ${release} → this checkout`)
    const version = (file: string, sql: string) => {
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        return Object.values(db.prepare(sql).get() as object)[0]
      } finally {
        db.close()
      }
    }
    assert.equal(
      version(path.join(root, 'data', 'directory.sqlite'), 'SELECT version FROM schema_version'),
      DIRECTORY_SCHEMA,
    )
    const accounts = fs.globSync(path.join(root, 'data', 'accounts', '*', '*.sqlite'))
    assert.ok(accounts.length >= USERS.length, accounts.join())
    for (const file of accounts) assert.equal(version(file, 'PRAGMA user_version'), STORE_SCHEMA, file)
  })

  it('every account logs in over IMAP and JMAP, and the app password still works', async () => {
    for (const u of USERS) {
      ;(await imapLogin(u)).close()
      await jmap(u, [['Mailbox/get', { ids: [] }]])
    }
    ;(await imapLogin(BOB, appPassword)).close()
    await jmap({ user: BOB.user, pass: appPassword }, [['Mailbox/get', { ids: [] }]])
  })

  it('every mailbox keeps its messages, UIDs, sizes and flags', async () => {
    assert.deepEqual(await snapshot(), seeded)
  })

  it('the attachment is byte-identical', async () => {
    const [, got] = await jmap(ALICE, [
      ['Email/query', { filter: { subject: 'with attachment' } }],
      ['Email/get', { '#ids': { resultOf: '0', name: 'Email/query', path: '/ids' }, properties: ['attachments'] }],
    ])
    const part = listOf<{ attachments: { blobId: string; name: string }[] }>(got)[0]?.attachments[0]
    assert.equal(part?.name, 'data.bin')
    const s = JSON.parse(
      (await request(http(), tlsOpts, 'GET', '/.well-known/jmap', { authorization: basic(ALICE.user, ALICE.pass) }))
        .text,
    )
    const url = new URL(
      (s.downloadUrl as string)
        .replace('{accountId}', s.primaryAccounts['urn:ietf:params:jmap:mail'])
        .replace('{blobId}', part.blobId)
        .replace('{name}', part.name)
        .replace('{type}', 'application/octet-stream'),
      `https://${HOST}`,
    )
    const r = await request(http(), tlsOpts, 'GET', `${url.pathname}${url.search}`, {
      authorization: basic(ALICE.user, ALICE.pass),
    })
    assert.equal(r.status, 200, r.text)
    assert.ok(r.body.equals(ATTACHMENT), `${r.body.length} bytes`)
  })

  it('the queued message is still queued, and delivers once the destination accepts it', async () => {
    assert.deepEqual(
      (await queueItems()).map((i) => i.id),
      [queued.id],
    )
    defer = false
    const retried = await json('POST', '/api/v1/queue/retry?domain=remote.test')
    assert.equal(retried.retried, 1)
    const [msg] = await eventually('the sink receives it', async () => {
      const found = sink.messages.filter((m) => m.body.toString().includes('Message-ID: <queued@example.test>'))
      return found.length ? found : null
    })
    assert.deepEqual(msg?.to, [REMOTE])
    await eventually('the queue empties', async () => (await queueItems()).length === 0)
  })

  it('the Sieve script is active and still files mail', async () => {
    const [list] = await sieve(ALICE, ['LISTSCRIPTS'])
    assert.match(list as string, /^"filter" ACTIVE\r\n/m)
    assert.match(await deliver(ALICE.user, 'invoice 2'), /^250 /m)
    await eventually('the second invoice filed', async () => (await uids(ALICE, 'Invoices', 'ALL')).length === 2)
  })

  it('the calendar event and the contact can be changed', async () => {
    const { events, cards } = seeded.jmap[ALICE.user] as Record<string, Record<string, unknown>[]>
    const event = events?.find((e) => e.title === EVENT.title)
    const card = cards?.find((c) => (c.name as { full?: string })?.full === CARD.name.full)
    assert.ok(event && card, JSON.stringify(seeded.jmap[ALICE.user]))
    const [events2, cards2] = await jmap(ALICE, [
      ['CalendarEvent/set', { update: { [event.id as string]: { title: 'Upgraded' } } }],
      ['ContactCard/set', { update: { [card.id as string]: { 'name/full': 'Carol Upgraded' } } }],
    ])
    assert.ok(
      (events2?.updated as Record<string, unknown>)?.[event.id as string] !== undefined,
      JSON.stringify(events2),
    )
    assert.ok((cards2?.updated as Record<string, unknown>)?.[card.id as string] !== undefined, JSON.stringify(cards2))
  })

  it('the list keeps its settings and subscriber, and delivers a post to member and subscriber', async () => {
    const list = await json('GET', `/api/v1/lists/${listId}`)
    assert.equal(list.settings.subjectPrefix, '[team]')
    assert.deepEqual(list.members, [ALICE.user])
    assert.deepEqual(
      list.subscribers.map((s: { address: string; status: string }) => [s.address, s.status]),
      [[BOB.user, 'active']],
    )
    assert.match(await deliver(`team@${DOMAIN}`, 'after the upgrade'), /^250 /m)
    for (const u of [ALICE, BOB])
      await eventually(
        `${u.user} gets the post`,
        async () => (await uids(u, 'INBOX', 'SUBJECT "[team] after the upgrade"')).length === 1,
      )
  })

  it('stops cleanly', async () => {
    assert.equal(await server?.stop(), 0, server?.output())
    server = undefined
  })
})
