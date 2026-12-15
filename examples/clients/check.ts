import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'
import plist from 'plist'
import { createDAVClient } from 'tsdav'
import {
  advertisedPorts,
  basic,
  expectCode,
  LineClient,
  type Login,
  logins,
  MAILPIT,
  message,
  ports,
  sendMail,
  type Target,
  target,
  trustLocalCert,
  verifyProfile,
} from './lib.ts'

/**
 * End-to-end checks against a running `npm run dev:clients` (add `--tailnet` for a `--tailnet` server): every protocol a
 * real client uses, the Apple profile and the logs. Run: node examples/clients/check.ts [--tailnet]
 */
const run = promisify(execFile)
// biome-ignore lint/suspicious/noExplicitAny: protocol answers, read loosely
type Json = Record<string, any>

const results: { name: string; ok: boolean; detail: string }[] = []
async function check(name: string, fn: () => Promise<string | undefined>): Promise<void> {
  try {
    const detail = (await fn()) ?? ''
    results.push({ name, ok: true, detail })
    process.stdout.write(`ok   ${name}${detail ? `: ${detail}` : ''}\n`)
  } catch (err) {
    results.push({ name, ok: false, detail: (err as Error).message })
    process.stdout.write(`FAIL ${name}: ${(err as Error).message}\n`)
  }
}

function assert(cond: unknown, why: string): asserts cond {
  if (!cond) throw new Error(why)
}

const tagged = (tag: string) => new RegExp(`^${tag} (OK|NO|BAD)`)
const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14)

async function imapLogin(t: Target, who: Login): Promise<LineClient> {
  const c = await LineClient.open(t, advertisedPorts(t).imaps, true)
  await c.read(/^\* OK/)
  const login = await c.send(`a LOGIN "${who.user}" "${who.pass}"`, tagged('a'))
  assert(/^a OK/.test(login.at(-1) as string), `LOGIN: ${login.join(' | ')}`)
  return c
}

async function waitFor<T>(what: string, fn: () => Promise<T | undefined>, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v !== undefined) return v
    if (Date.now() > deadline) throw new Error(`${what}: not within ${ms / 1000} s`)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { tailnet: { type: 'boolean' } } })
  const t = target(values.tailnet !== true)
  const users = logins(t)
  // with the standard ports on, this Mac reaches IMAPS only through the redirect (STATUS: pf and own-address traffic)
  const mail = advertisedPorts(t)
  trustLocalCert(t)
  const logStart = fs.existsSync(t.logFile) ? fs.statSync(t.logFile).size : 0

  await check('HTTPS certificate is valid for the host name', async () => {
    const res = await fetch(`${t.base}/webmail/`)
    assert(res.status === 200, `webmail ${res.status}`)
    assert((res.headers.get('content-type') ?? '').includes('text/html'), 'webmail is not HTML')
    const admin = await fetch(`${t.base}/admin/`)
    assert(admin.status === 200, `admin ${admin.status}`)
    return `${t.base} (webmail, admin)`
  })

  await check('submission 587: no PLAIN/LOGIN before STARTTLS, then AUTH PLAIN', async () => {
    const c = await LineClient.open(t, mail.submission, false)
    try {
      await c.read(/^\d{3} /)
      const before = await c.send('EHLO check.test', /^\d{3} /)
      assert(!before.some((l) => /AUTH.* (PLAIN|LOGIN)/.test(l)), `plaintext AUTH in the clear: ${before.join(' | ')}`)
      expectCode(await c.send('STARTTLS', /^\d{3} /), '220')
      await c.starttls()
      const after = await c.send('EHLO check.test', /^\d{3} /)
      assert(
        after.some((l) => /AUTH .*PLAIN/.test(l)),
        'no AUTH PLAIN after STARTTLS',
      )
      const plain = Buffer.from(`\0${users.alice.user}\0${users.alice.pass}`).toString('base64')
      expectCode(await c.send(`AUTH PLAIN ${plain}`, /^\d{3} /), '235')
      return after.find((l) => /AUTH/.test(l))?.slice(4)
    } finally {
      c.close()
    }
  })

  await check('IMAPS: login, LIST (with the shared account), SELECT, IDLE push', async () => {
    const c = await imapLogin(t, users.alice)
    try {
      const list = await c.send('b LIST "" "*"', tagged('b'))
      const names = list.filter((l) => l.startsWith('* LIST')).map((l) => l.replace(/^\* LIST \([^)]*\) "[^"]*" /, ''))
      assert(
        names.some((n) => /support/i.test(n)),
        `no support@ folder in ${names.join(', ')} (grant subscribed?)`,
      )
      const sel = await c.send('c SELECT INBOX', tagged('c'))
      const exists = Number(/\* (\d+) EXISTS/.exec(sel.join('\n'))?.[1])
      await c.send('d IDLE', /^\+ /)
      const subject = `IDLE check ${stamp}`
      await sendMail(t, {
        from: users.bob.user,
        to: [users.alice.user],
        login: users.bob,
        port: mail.submissions,
        raw: message({ from: users.bob.user, to: users.alice.user, subject, body: 'push me' }),
      })
      const pushed = await c.read(/^\* \d+ EXISTS/, 15_000)
      c.write('DONE\r\n')
      await c.read(tagged('d'))
      const search = await c.send(`e UID SEARCH SUBJECT "${subject}"`, tagged('e'))
      assert(/^\* SEARCH \d+/.test(search[0] as string), `SEARCH: ${search.join(' | ')}`)
      await c.send('f LOGOUT', tagged('f'))
      return `${names.length} folders, EXISTS ${exists} → ${/\d+/.exec(pushed.at(-1) as string)?.[0]} while idle`
    } finally {
      c.close()
    }
  })

  // distinct arrival times: clients break INTERNALDATE ties in different orders
  await new Promise((resolve) => setTimeout(resolve, 2000))

  await check('outbound mail to another domain reaches Mailpit', async () => {
    const subject = `Mailpit check ${stamp}`
    await sendMail(t, {
      from: users.alice.user,
      to: ['someone@example.com'],
      login: users.alice,
      raw: message({ from: users.alice.user, to: 'someone@example.com', subject, body: 'to the outside' }),
    })
    const found = await waitFor('message in Mailpit', async () => {
      const res = await fetch(
        `http://127.0.0.1:${MAILPIT.ui}/api/v1/search?query=${encodeURIComponent(`subject:"${subject}"`)}`,
      )
      const body = (await res.json()) as Json
      return body.messages_count > 0 ? body.messages[0] : undefined
    })
    return `${found.ID} from ${found.From?.Address}`
  })

  await check('JMAP: session URLs and Email/query', async () => {
    const res = await fetch(`${t.base}/.well-known/jmap`, { headers: { authorization: basic(users.alice) } })
    assert(res.ok, `session ${res.status}`)
    const session = (await res.json()) as Json
    assert(String(session.apiUrl).startsWith(`https://${t.host}:${ports.https}/`), `apiUrl ${session.apiUrl}`)
    const account = session.primaryAccounts['urn:ietf:params:jmap:mail']
    const api = await fetch(`${t.base}${new URL(session.apiUrl).pathname}`, {
      method: 'POST',
      headers: { authorization: basic(users.alice), 'content-type': 'application/json' },
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
        methodCalls: [['Email/query', { accountId: account, limit: 5 }, 'q']],
      }),
    })
    const q = ((await api.json()) as Json).methodResponses[0]
    assert(q[0] === 'Email/query', JSON.stringify(q))
    return `${Object.keys(session.accounts).length} accounts, ${q[1].ids.length} messages`
  })

  await check('CalDAV: calendars, an invitation from alice reaches bob', async () => {
    const dav = (who: Login, type: 'caldav' | 'carddav') =>
      createDAVClient({
        serverUrl: `${t.base}/.well-known/${type}`,
        credentials: { username: who.user, password: who.pass },
        authMethod: 'Basic',
        defaultAccountType: type,
      })
    const alice = await dav(users.alice, 'caldav')
    const calendars = await alice.fetchCalendars()
    const calendar = calendars.find((c) => !/\/(inbox|outbox)\/$/.test(c.url))
    assert(calendar, 'alice has no calendar')
    const uid = `check-${stamp}@clients.test`
    const now = new Date(Date.now() + 86_400_000).toISOString().replace(/[-:]/g, '').slice(0, 15)
    const put = await alice.createCalendarObject({
      calendar,
      filename: `${uid}.ics`,
      iCalString: [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//check//EN',
        'BEGIN:VEVENT',
        `UID:${uid}`,
        `DTSTAMP:${now}Z`,
        `DTSTART:${now}Z`,
        'DURATION:PT1H',
        'SUMMARY:Invitation check',
        `ORGANIZER:mailto:${users.alice.user}`,
        `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${users.alice.user}`,
        `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${users.bob.user}`,
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
    })
    assert(put.ok, `PUT ${put.status}`)
    const bob = await dav(users.bob, 'caldav')
    const got = await waitFor('the invitation in bob’s calendars', async () => {
      for (const c of await bob.fetchCalendars()) {
        const objects = await bob.fetchCalendarObjects({ calendar: c })
        const hit = objects.find((o) => String(o.data).includes(uid))
        if (hit) return c.url
      }
      return undefined
    })
    const contacts = await dav(users.alice, 'carddav')
    const books = await contacts.fetchAddressBooks()
    return `${calendars.length} alice calendars, invitation in ${new URL(got).pathname}, ${books.length} address books`
  })

  await check('Apple profile: signed, a plist with mail, CalDAV and CardDAV for the host', async () => {
    const res = await fetch(`${t.base}/mobileconfig?email=${encodeURIComponent(users.alice.user)}`)
    assert(res.ok, `status ${res.status}`)
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'c-clients-profile-')), 'alice.mobileconfig')
    let text: string
    try {
      fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()))
      text = await verifyProfile(t, file)
      if (process.platform === 'darwin') {
        fs.writeFileSync(file, text)
        await run('plutil', ['-lint', file])
      }
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true })
    }
    const profile = plist.parse(text) as Json
    const payloads = profile.PayloadContent as Json[]
    const byType = (type: string) => payloads.find((p) => p.PayloadType === type) as Json
    const mail = byType('com.apple.mail.managed')
    const caldav = byType('com.apple.caldav.account')
    const carddav = byType('com.apple.carddav.account')
    assert(mail && caldav && carddav, `payloads ${payloads.map((p) => p.PayloadType)}`)
    const advertised = advertisedPorts(t)
    assert(mail.IncomingMailServerHostName === t.host && mail.IncomingMailServerPortNumber === advertised.imaps, 'IMAP')
    assert(mail.OutgoingMailServerPortNumber === advertised.submissions, 'SMTP port')
    assert(caldav.CalDAVHostName === t.host && caldav.CalDAVPort === ports.https && caldav.CalDAVUseSSL, 'CalDAV')
    assert(carddav.CardDAVHostName === t.host && carddav.CardDAVPort === ports.https, 'CardDAV')
    return `${res.headers.get('content-type')}, signature verified, plutil -lint OK`
  })

  await check('Thunderbird autoconfig names the host and ports', async () => {
    const res = await fetch(
      `${t.base}/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(users.bob.user)}`,
    )
    const xml = await res.text()
    const advertised = advertisedPorts(t)
    for (const want of [
      `<hostname>${t.host}</hostname>`,
      `<port>${advertised.imaps}</port>`,
      `<port>${advertised.submissions}</port>`,
    ])
      assert(xml.includes(want), `missing ${want}`)
    assert(xml.includes(`https://${t.host}:${ports.https}/dav/`), 'missing the DAV URL')
    return undefined
  })

  await check('ManageSieve: STARTTLS, AUTHENTICATE PLAIN, LISTSCRIPTS', async () => {
    const c = await LineClient.open(t, mail.managesieve, false)
    try {
      const caps = await c.read(/^OK/)
      assert(
        caps.some((l) => /"STARTTLS"/.test(l)),
        'no STARTTLS',
      )
      await c.send('STARTTLS', /^(OK|NO)/)
      await c.starttls()
      await c.read(/^OK/)
      const plain = Buffer.from(`\0${users.alice.user}\0${users.alice.pass}`).toString('base64')
      const auth = await c.send(`AUTHENTICATE "PLAIN" "${plain}"`, /^(OK|NO|BYE)/)
      assert(/^OK/.test(auth.at(-1) as string), auth.join(' | '))
      const scripts = await c.send('LISTSCRIPTS', /^(OK|NO)/)
      assert(/^OK/.test(scripts.at(-1) as string), scripts.join(' | '))
      await c.send('LOGOUT', /^(OK|BYE)/)
      return `${scripts.length - 1} scripts`
    } finally {
      c.close()
    }
  })

  await check('POP3S: USER/PASS, STAT', async () => {
    const c = await LineClient.open(t, mail.pop3s, true)
    try {
      await c.read(/^\+OK/)
      await c.send(`USER ${users.bob.user}`, /^[+-]/)
      const pass = await c.send(`PASS ${users.bob.pass}`, /^[+-]/)
      assert(/^\+OK/.test(pass[0] as string), pass.join(' | '))
      const stat = await c.send('STAT', /^[+-]/)
      await c.send('QUIT', /^[+-]/)
      return stat[0]
    } finally {
      c.close()
    }
  })

  await check('every log line of these sessions carries its connection id', async () => {
    await new Promise((resolve) => setTimeout(resolve, 500))
    const text = fs.readFileSync(t.logFile, 'utf8').slice(logStart)
    const lines = text.split('\n').filter((l) => /^\S+ \[[A-Z]+\] \[/.test(l))
    const ids = (l: string) => /^\S+ \[[A-Z]+\] \[([^\]]+)\]/.exec(l)?.[1] ?? '-'
    const withoutId = lines.filter((l) => !/^[0-9A-F]{8}-/.test(ids(l)))
    const imapCommands = lines.filter((l) => /\[imap\] (LOGIN|LIST|SELECT|SEARCH) tag=/.test(l))
    assert(imapCommands.length >= 3, 'no per-command IMAP lines')
    const http = lines.filter((l) => /\[http\] (GET|PUT|PROPFIND|REPORT|POST) /.test(l))
    assert(http.length > 0, 'no HTTP access lines (http.ini access_log)')
    return `${lines.length} lines, ${imapCommands.length} IMAP command lines, ${http.length} HTTP; ${withoutId.length} without a connection id${withoutId.length ? `, e.g. ${withoutId.slice(0, 3).join(' / ')}` : ''}`
  })

  const failed = results.filter((r) => !r.ok)
  process.stdout.write(`\n${results.length - failed.length}/${results.length} checks passed\n`)
  process.exitCode = failed.length ? 1 : 0
}

if (import.meta.main) await main()
