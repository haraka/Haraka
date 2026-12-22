import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Server, videoProviderRef } from 'haraka'
import { createServer } from 'haraka-suite'
import { fakeVideoProvider } from './fake-video.ts'
import { connectApp } from './oauth-app.ts'
import { makeCa, makeUser, p12 } from './pki.ts'
import { planningDay } from './suite-dates.ts'

const repo = fileURLToPath(new URL('../../../../../../', import.meta.url))
export const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }

const basic = `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}`

/** One JMAP request as alice, for seeding. */
export async function jmap(base: string, calls: unknown[]): Promise<[string, Record<string, unknown>, string][]> {
  const res = await fetch(`${base}/jmap/api`, {
    method: 'POST',
    headers: { authorization: basic, 'content-type': 'application/json' },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'],
      methodCalls: calls,
    }),
  })
  if (!res.ok) throw new Error(`JMAP ${res.status}: ${await res.text()}`)
  return ((await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }).methodResponses
}

/**
 * The real suite from a copy of examples/suite (see `start`). The browser signs in through `/auth` (cookie + CSRF
 * token); the seeding below uses HTTP Basic, which s-auth also accepts.
 */
export async function startSuite(): Promise<() => Promise<void>> {
  const suite = await startSuiteServer()
  try {
    process.env.WEBMAIL_SUITE_URL = suite.base
    process.env.WEBMAIL_SMIME_DIR = path.join(suite.root, 'smime')
    await seed(suite.base)
    await connectApp(suite.base, ALICE, 'Assistant Desktop', ['mail:read', 'mail:send', 'calendar:read'])
  } catch (err) {
    await suite.stop()
    throw err
  }
  return suite.stop
}

export interface SuiteServer {
  /** `http://127.0.0.1:<port>`; `https` when `files` turn `tls=true` on in `http.ini`. */
  readonly base: string
  readonly root: string
  stop(): Promise<void>
}

/**
 * The `http.ini` and `tls.ini` that put the suite on HTTPS with a throwaway certificate (P-256, `127.0.0.1`), for
 * browser tests of Secure cookies. `remove` deletes the key files.
 */
export async function loopbackTls(): Promise<{ files: Record<string, string>; remove(): Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'webmail-tls-'))
  const ca = await makeCa('Loopback root')
  const server = await makeUser(ca, 'loopback@suite.test', { ec: true, eku: ['1.3.6.1.5.5.7.3.1'] })
  await writeFile(path.join(dir, 'key.pem'), server.keyPem)
  await writeFile(path.join(dir, 'cert.pem'), server.certPem)
  return {
    files: {
      'http.ini': '[main]\nhost=127.0.0.1\nport=0\ntls=true\n',
      'tls.ini': `[main]\nkey=${path.join(dir, 'key.pem')}\ncert=${path.join(dir, 'cert.pem')}\n`,
    },
    remove: () => rm(dir, { recursive: true, force: true }),
  }
}

/** The suite, unseeded; `files` (name → content) replace the copy's config files. */
export async function startSuiteServer(files: Readonly<Record<string, string>> = {}): Promise<SuiteServer> {
  const root = await mkdtemp(path.join(tmpdir(), 'webmail-suite-'))
  try {
    return await start(root, files)
  } catch (err) {
    await rm(root, { recursive: true, force: true })
    throw err
  }
}

async function start(root: string, files: Readonly<Record<string, string>>): Promise<SuiteServer> {
  await cp(path.join(repo, 'examples/suite'), root, { recursive: true })
  await symlink(path.join(repo, 'node_modules'), path.join(root, 'node_modules'))
  const dir = path.join(root, 'config')
  // The suite as `npm run dev:suite` runs it, every service included, moved to OS-chosen ports and to data
  // directories inside this run's temp dir. JMAP's public URL is pinned to the example's port, so it goes.
  for (const file of await readdir(dir)) {
    if (!file.endsWith('.ini')) continue
    const text = await readFile(path.join(dir, file), 'utf8')
    await writeFile(
      path.join(dir, file),
      text
        .replace(/^port=\d+$/gm, 'port=0')
        .replace(/=127\.0\.0\.1:\d+$/gm, '=127.0.0.1:0')
        .replaceAll('../../.work/suite/', `${root}/data/`),
    )
  }
  await rm(path.join(dir, 'jmap.ini'), { force: true })
  // every visitor in the e2e books from 127.0.0.1
  await writeFile(path.join(dir, 'jmap.ini'), '[booking]\nper_ip=0\n')
  // haraka-suite/mcp, so the OAuth grants the Connected apps settings list exist
  await writeFile(path.join(dir, 'services'), `${await readFile(path.join(dir, 'services'), 'utf8')}mcp\n`)
  await writeFile(path.join(dir, 'mcp.ini'), '[main]\nenabled=true\n')
  // replies to the seeded invitations' external organizer would bounce into alice's inbox; local scheduling stays on
  await writeFile(
    path.join(dir, 'dav.ini'),
    `${await readFile(path.join(dir, 'dav.ini'), 'utf8')}\n[scheduling]\nimip=false\n`,
  )
  await writeFile(path.join(dir, 'log.ini'), '[main]\nlevel=warn\n')
  // a file over 60 MB is refused by the browser, which the Files e2e tests without sending that much
  await writeFile(path.join(dir, 'files.ini'), '[limits]\nmax_file_size=60MB\n')
  // group changes the sharing tests make apply at once instead of after the 60 s membership cache
  await writeFile(
    path.join(dir, 'store.ini'),
    `${await readFile(path.join(dir, 'store.ini'), 'utf8')}\n[sharing]\nmembership_ttl=0\n`,
  )
  await writeFile(
    path.join(dir, 'auth.ini'),
    `${await readFile(path.join(dir, 'auth.ini'), 'utf8')}\n[main]\nscrypt_cost=10\n`,
  )
  await writeFile(path.join(dir, 'webmail.ini'), '[smime]\nenabled=true\n')
  await smimeFiles(path.join(root, 'smime'))
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(dir, name), content)
  const server: Server = await createServer({
    config: { dir },
    services: [{ ref: videoProviderRef, impl: fakeVideoProvider }],
  })
  try {
    await server.listen()
    const http = server.http
    if (http === null) throw new Error('no HTTP listener')
    return {
      base: `${/^tls=true$/m.test(files['http.ini'] ?? '') ? 'https' : 'http'}://127.0.0.1:${http.port}`,
      root,
      stop: async () => {
        await server.close()
        await rm(root, { recursive: true, force: true })
      },
    }
  } catch (err) {
    await server.close()
    throw err
  }
}

/**
 * A test CA and S/MIME certificates for alice and bob, as files the browser imports: `root.pem` (trusted in
 * Settings, since Node's roots do not know it) and `<user>.p12` (password `p12-pass`). WEBMAIL_SMIME_DIR names the
 * directory, which goes with the suite's temp dir.
 */
async function smimeFiles(dir: string): Promise<void> {
  await mkdir(dir)
  const ca = await makeCa()
  await writeFile(path.join(dir, 'root.pem'), ca.pem)
  for (const user of ['alice', 'bob'])
    await writeFile(path.join(dir, `${user}.p12`), p12(await makeUser(ca, `${user}@suite.test`), [ca], 'p12-pass'))
}

/** An iMIP message from an external organizer (RFC 6047): the invitation, an update, the cancellation. */
const invite = (method: string, sequence: number, hour: string) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//suite//EN',
    `METHOD:${method}`,
    'BEGIN:VEVENT',
    'UID:planning-2026@example.net',
    `SEQUENCE:${sequence}`,
    'DTSTAMP:20261001T100000Z',
    `DTSTART;TZID=America/New_York:${planningDay().replaceAll('-', '')}T${hour}0000`,
    'DURATION:PT1H',
    'SUMMARY:Planning',
    'LOCATION:Room 4',
    ...(method === 'CANCEL' ? ['STATUS:CANCELLED'] : []),
    'ORGANIZER;CN=Dave Lister:mailto:dave@example.net',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION:mailto:${ALICE.username}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

async function seed(base: string): Promise<void> {
  const session = (await (await fetch(`${base}/.well-known/jmap`, { headers: { authorization: basic } })).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail']
  const [[, boxes]] = (await jmap(base, [['Mailbox/get', { accountId, properties: ['role', 'name'] }, 'm']])) as [
    [string, { list: { id: string; role: string | null }[] }, string],
  ]
  if (boxes.list === undefined) throw new Error(`Mailbox/get failed: ${JSON.stringify(boxes)}`)
  const inbox = boxes.list.find((m) => m.role === 'inbox')?.id
  if (inbox === undefined) throw new Error(`no inbox in ${JSON.stringify(boxes)}`)
  // A 1×1 PNG for the attachment preview.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  const up = (await (
    await fetch(`${base}/jmap/upload/${accountId}/`, {
      method: 'POST',
      headers: { authorization: basic, 'content-type': 'image/png' },
      body: png,
    })
  ).json()) as { blobId: string }
  const create: Record<string, unknown> = {
    pic: {
      mailboxIds: { [inbox]: true },
      keywords: { $seen: true },
      from: [{ name: 'Carol Danvers', email: 'carol@example.org' }],
      to: [{ name: 'Alice', email: ALICE.username }],
      subject: 'With a picture',
      receivedAt: '2026-10-01T09:00:00Z',
      textBody: [{ partId: 't', type: 'text/plain' }],
      bodyValues: { t: { value: 'See the picture.' } },
      attachments: [{ blobId: up.blobId, type: 'image/png', name: 'dot.png', disposition: 'attachment' }],
    },
  }
  const people = ['Bob Builder <bob@suite.test>', 'Carol Danvers <carol@example.org>', 'Dave Lister <dave@example.net>']
  for (let i = 0; i < 30; i++) {
    const [name, email] = (people[i % people.length] as string).split(/ <|>/) as [string, string]
    create[`e${i}`] = {
      mailboxIds: { [inbox]: true },
      keywords: i < 25 ? { $seen: true } : {},
      from: [{ name, email }],
      to: [{ name: 'Alice', email: ALICE.username }],
      subject: i === 7 ? 'Hostile HTML' : `Suite message ${i}`,
      receivedAt: new Date(Date.UTC(2026, 10, 1 + i)).toISOString().replace(/\.\d+Z$/, 'Z'),
      ...(i === 7
        ? {
            htmlBody: [{ partId: 'h', type: 'text/html' }],
            bodyValues: {
              h: {
                value:
                  '<p>Hi <a href="https://example.com/">link</a></p><img src="https://tracker.example/p.gif"><script>parent.pwned=1</script>',
              },
            },
          }
        : {
            textBody: [{ partId: 't', type: 'text/plain' }],
            bodyValues: { t: { value: `Body of suite message ${i}\n\n> quoted\n` } },
          }),
    }
  }
  // Invitations for the invitation card
  const imip: [string, string, number, string][] = [
    ['Invitation: Planning', 'REQUEST', 0, '09'],
    ['Updated invitation: Planning', 'REQUEST', 1, '10'],
    ['Cancelled: Planning', 'CANCEL', 2, '10'],
  ]
  for (const [i, [subject, method, sequence, hour]] of imip.entries()) {
    const ics = (await (
      await fetch(`${base}/jmap/upload/${accountId}/`, {
        method: 'POST',
        headers: { authorization: basic, 'content-type': 'text/calendar' },
        body: invite(method, sequence, hour),
      })
    ).json()) as { blobId: string }
    create[`imip${i}`] = {
      mailboxIds: { [inbox]: true },
      keywords: { $seen: true },
      from: [{ name: 'Dave Lister', email: 'dave@example.net' }],
      to: [{ name: 'Alice', email: ALICE.username }],
      // the webmail applies an update or a cancel to the stored event only from its authenticated organizer
      'header:Authentication-Results:asRaw': ' mail.suite.test; dkim=pass header.d=example.net',
      subject,
      receivedAt: `2026-10-0${2 + i}T09:00:00Z`,
      textBody: [{ partId: 't', type: 'text/plain' }],
      bodyValues: { t: { value: `${subject}.` } },
      attachments: [{ blobId: ics.blobId, type: 'text/calendar', name: 'invite.ics', disposition: 'attachment' }],
    }
  }
  const [name, res] = (await jmap(base, [['Email/set', { accountId, create }, 's']]))[0] as [
    string,
    Record<string, unknown>,
    string,
  ]
  const notCreated = (res as { notCreated?: Record<string, unknown> }).notCreated
  if (name !== 'Email/set' || (notCreated && Object.keys(notCreated).length))
    throw new Error(`seed failed: ${JSON.stringify(res).slice(0, 500)}`)
}
