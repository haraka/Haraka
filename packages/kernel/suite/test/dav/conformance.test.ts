import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import {
  adaptTest,
  caldavtesterArgs,
  compare,
  fetchCalDavTester,
  main,
  parseResults,
  prepare,
  runCalDavTester,
  SUBSTITUTIONS,
  serverInfo,
} from '../../../../../conformance/dav/caldavtester.ts'
import {
  CALDAV_STEPS,
  differences,
  main as radicaleMain,
  normaliseMultistatus,
  runSteps,
  STEPS,
  startRadicale,
  waitFor,
} from '../../../../../conformance/dav/radicale.ts'
import { caldavtesterUsers, startDavServer } from '../../../../../conformance/dav/server.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dav-conformance-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

/** Stands in for a CLI: logs its arguments, prints $FAKE_STDOUT, exits with $FAKE_EXIT; `git clone` makes the target. */
function fakeBin(name: string): string {
  const file = path.join(dir, name)
  fs.writeFileSync(
    file,
    `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(path.join(dir, `${name}.log`))}, JSON.stringify(args) + '\\n')
if (args[0] === 'clone') fs.mkdirSync(args.at(-1), { recursive: true })
if (process.env.FAKE_STDOUT) process.stdout.write(process.env.FAKE_STDOUT)
process.exit(Number(process.env.FAKE_EXIT ?? 0))`,
  )
  fs.chmodSync(file, 0o755)
  return file
}
const git = fakeBin('git')
const dockerBin = fakeBin('docker')
const calls = (name: string) =>
  fs
    .readFileSync(path.join(dir, `${name}.log`), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as string[])

async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  Object.assign(process.env, env)
  try {
    return await fn()
  } finally {
    for (const k of Object.keys(env)) delete process.env[k]
  }
}

const TEMPLATE = `<serverinfo><host>localhost</host><nonsslport>8008</nonsslport><features><feature>quota</feature></features><substitutions>${Object.keys(
  SUBSTITUTIONS,
)
  .map((k) => `<substitution><key>${k}</key>\n<value>old</value></substitution>`)
  .join('')}</substitutions></serverinfo>`

const REPORT = `
.cfg.tests.CardDAV.put
  Suite: PUT VCARD
    Test: 1                                                       [OK]
======================================================================
[FAILED]
Failed Verifier: statusCode

.cfg.tests.CardDAV.put/PUT groups/1
======================================================================
[ERROR]
Start items failed - tests will not be run.

.cfg.tests.CardDAV.sync-report
----------------------------------------------------------------------
Ran 12 tests in 0.5s

FAILED (ok=9, ignored=1, failed=1, errors=1)
`

/** A CalDAVTester checkout with just what `prepare` reads. */
function fakeTester(root: string): string {
  const tester = path.join(root, 'ccs-caldavtester')
  fs.mkdirSync(path.join(tester, 'scripts', 'server'), { recursive: true })
  fs.mkdirSync(path.join(tester, 'scripts', 'tests', 'CardDAV'), { recursive: true })
  fs.writeFileSync(path.join(tester, 'scripts', 'server', 'serverinfo.xml'), TEMPLATE)
  fs.writeFileSync(path.join(tester, 'scripts', 'server', 'serverinfo.dtd'), '<!-- dtd -->')
  fs.writeFileSync(
    path.join(tester, 'scripts', 'tests', 'CardDAV', 'sync.xml'),
    '<caldavtest><start><request>\n<method>DELETE</method>\n<ruri>$addressbookpath1:/</ruri>\n</request></start></caldavtest>',
  )
  fs.writeFileSync(path.join(tester, 'scripts', 'tests', 'CardDAV', 'caldavtest.dtd'), '<!-- dtd -->')
  fs.mkdirSync(path.join(tester, 'scripts', 'tests', 'CalDAV'), { recursive: true })
  fs.writeFileSync(
    path.join(tester, 'scripts', 'tests', 'CalDAV', 'del.xml'),
    '<caldavtest><start><request><method>DELETE</method><ruri>$calendarpath1:/</ruri></request></start></caldavtest>',
  )
  return tester
}

describe('CalDAVTester runner', () => {
  it('points serverinfo.xml at this server', () => {
    const s = serverInfo(TEMPLATE, 'host.docker.internal', 4321)
    assert.match(s, /<host>host.docker.internal<\/host><nonsslport>4321<\/nonsslport>/)
    assert.match(s, /<feature>carddav<\/feature>/)
    assert.doesNotMatch(s, /quota/)
    assert.match(s, /<key>\$root:<\/key>\n<value>\/dav\/<\/value>/)
    assert.throws(() => serverInfo('<serverinfo/>', 'h', 1), /no substitution/)
  })

  it('re-creates an address book a start deletes', () => {
    const adapted = adaptTest(
      '<x><start><request><method>DELETE</method><ruri>$addressbookpath1:/</ruri></request></start><request><method>DELETE</method><ruri>$addressbookpath2:/</ruri></request></x>',
    )
    assert.equal((adapted.match(/MKCOL/g) ?? []).length, 1)
    assert.match(
      adapted,
      /<\/request><request><method>MKCOL<\/method><ruri>\$addressbookpath1:\/<\/ruri><\/request><\/start>/,
    )
  })

  it('reads the summary and the failures, and compares them with the expected list', () => {
    const r = parseResults(REPORT)
    assert.deepEqual(r, {
      ran: 12,
      ok: 9,
      ignored: 1,
      failed: 1,
      errors: 1,
      failures: ['CardDAV.put/PUT groups/1', 'CardDAV.sync-report'],
    })
    assert.deepEqual(compare(r, { 'CardDAV.put/PUT groups/1': 'why', 'gone/1': 'fixed now' }), {
      unexpected: ['CardDAV.sync-report'],
      fixed: ['gone/1'],
    })
    assert.equal(parseResults('').ran, 0)
  })

  it('clones once and prepares the config directory', async () => {
    const work = path.join(dir, 'work')
    const first = await fetchCalDavTester(work, git)
    await fetchCalDavTester(work, git)
    assert.equal(calls('git').length, 2)
    assert.ok(fs.existsSync(first.pycalendar))
    const root = path.join(dir, 'prep')
    const config = prepare(fakeTester(root), root, 'h', 99)
    assert.match(fs.readFileSync(path.join(config, 'serverinfo.xml'), 'utf8'), /<nonsslport>99</)
    assert.match(fs.readFileSync(path.join(config, 'tests', 'CardDAV', 'sync.xml'), 'utf8'), /MKCOL/)
    assert.ok(fs.existsSync(path.join(config, 'tests', 'CardDAV', 'caldavtest.dtd')))
    assert.match(fs.readFileSync(path.join(config, 'tests', 'CalDAV', 'del.xml'), 'utf8'), /MKCOL/)
  })

  it("runs the container read-only, keeping a failing run's report", async () => {
    const o = { tester: '/t', pycalendar: '/p', config: '/c', files: ['CardDAV/put.xml'], name: 'n', network: 'host' }
    const args = caldavtesterArgs(o)
    assert.deepEqual(args.slice(0, 6), ['run', '--rm', '--name', 'n', '--network', 'host'])
    assert.ok(args.includes('/t:/cdt:ro'))
    assert.match(
      args.at(-1) as string,
      /testcaldav\.py -s \/cfg\/serverinfo\.xml -x \/cfg\/tests --print-details-onfail CardDAV\/put\.xml$/,
    )
    assert.equal(
      await withEnv({ FAKE_STDOUT: 'report', FAKE_EXIT: '1' }, () => runCalDavTester(o, dockerBin)),
      'report',
    )
    await assert.rejects(withEnv({ FAKE_EXIT: '2' }, () => runCalDavTester(o, dockerBin)))
  })

  it('runs end to end against its own server and fails on unexpected failures', async () => {
    const work = path.join(dir, 'e2e')
    fakeTester(work)
    fs.mkdirSync(path.join(work, 'ccs-pycalendar'))
    const expected = path.join(dir, 'expected.json')
    fs.writeFileSync(expected, JSON.stringify({ 'CardDAV.put/PUT groups/1': 'documented' }))
    const out: string[] = []
    const writer = { write: (s: string) => out.push(s) === 0 }
    const output = path.join(dir, 'report.txt')
    const ok = await withEnv({ FAKE_STDOUT: REPORT.replace('.cfg.tests.CardDAV.sync-report\n', '') }, () =>
      main(['--work', work, '--expected', expected, '--output', output, '--network', 'host'], writer, dockerBin, git),
    )
    assert.equal(fs.readFileSync(output, 'utf8').length > 0, true)
    assert.equal(ok, 0, out.join(''))
    const port = await withEnv({ FAKE_STDOUT: REPORT }, () =>
      main(
        ['--work', work, '--expected', expected, '--port', '1', '--files', 'CardDAV/sync.xml'],
        writer,
        dockerBin,
        git,
      ),
    )
    assert.equal(port, 1)
    assert.match(out.at(-1) as string, /"unexpected": \[\n {2}"CardDAV.sync-report"/)
    const last = calls('docker').at(-1) as string[]
    assert.match(last.at(-1) as string, /CardDAV\/sync\.xml$/)
    // the sharing suites: their files and features; expectations of files not run are not reported fixed
    const sharing = await withEnv({ FAKE_STDOUT: REPORT }, () =>
      main(['--work', work, '--expected', expected, '--port', '1', '--suite', 'sharing'], writer, dockerBin, git),
    )
    assert.equal(sharing, 1)
    assert.match((calls('docker').at(-1) as string[]).at(-1) as string, /CalDAV\/calendaruserproxy\.xml/)
    assert.match(fs.readFileSync(path.join(work, 'config', 'serverinfo.xml'), 'utf8'), /<feature>shared-calendars</)
    assert.doesNotMatch(out.at(-1) as string, /"fixed": \[\n/)
  })
})

describe('the conformance DAV server', () => {
  it("serves CalDAVTester's accounts with Basic and the well-known redirect", async () => {
    const lines: string[] = []
    const s = await startDavServer({ users: caldavtesterUsers(2), logLevel: 'protocol', log: (l) => lines.push(l) })
    try {
      const auth = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`
      const ok = await fetch(`${s.url}/dav/principals/user02/`, {
        method: 'PROPFIND',
        headers: { depth: '0', authorization: auth('user02', 'user02') },
      })
      assert.equal(ok.status, 207)
      assert.match(await ok.text(), /User 02/)
      assert.equal(
        (await fetch(`${s.url}/dav/`, { method: 'PROPFIND', headers: { authorization: auth('user02', 'bad') } }))
          .status,
        401,
      )
      assert.equal(
        (await fetch(`${s.url}/dav/`, { method: 'PROPFIND', headers: { authorization: 'Bearer x' } })).status,
        401,
      )
      const redirect = await fetch(`${s.url}/.well-known/carddav/`, { redirect: 'manual' })
      assert.equal(redirect.status, 301)
      assert.ok(lines.some((l) => /PROPFIND \/dav\/principals\/user02\/ 207/.test(l)))
      // scheduling between the test accounts: user01 invites user02 and an unknown address
      const invite = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:x',
        'BEGIN:VEVENT',
        'UID:c1',
        'DTSTAMP:20260101T000000Z',
        'DTSTART:20260302T090000Z',
        'ORGANIZER:mailto:user01@example.com',
        'ATTENDEE:mailto:user02@example.com',
        'ATTENDEE:mailto:x@nowhere.test',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n')
      const put = await fetch(`${s.url}/dav/calendars/user01/default/c1.ics`, {
        method: 'PUT',
        body: invite,
        headers: { authorization: auth('user01', 'user01'), 'content-type': 'text/calendar' },
      })
      assert.equal(put.status, 201)
      const inbox = await fetch(`${s.url}/dav/calendars/user02/inbox/`, {
        method: 'PROPFIND',
        headers: { depth: '1', authorization: auth('user02', 'user02') },
      })
      assert.match(await inbox.text(), /inbox\/[^<]+\.ics/)
    } finally {
      await s.close()
    }
  })
})

describe('Radicale differential', () => {
  const target = (url: string, name: string) => ({
    name,
    origin: url,
    root: '/dav/',
    principal: '/dav/principals/user01/',
    home: '/dav/addressbooks/user01/',
    calendarHome: '/dav/calendars/user01/',
  })

  it('finds no differences between two of our own servers', async () => {
    const [a, b] = await Promise.all([startDavServer(), startDavServer()])
    try {
      const ours = await runSteps(target(a.url, 'a'), 'user01')
      const theirs = await runSteps(target(b.url, 'b'), 'user01')
      assert.equal(ours.length, STEPS.length + CALDAV_STEPS.length)
      assert.deepEqual(differences(ours, theirs), [])
      assert.equal(ours.find((r) => r.step === 'PUT stale If-Match')?.status, 412)
      assert.ok(ours.find((r) => r.step === 'delta sync')?.body.some((l) => / 404$/.test(l)))
    } finally {
      await Promise.all([a.close(), b.close()])
    }
  })

  it('marks a body that is not XML', () => {
    const c = { t: target('http://x', 'x'), book: '/b/', calendar: '/c/', etags: new Map(), token: '' }
    assert.deepEqual(normaliseMultistatus('<oops', c), ['<not XML>'])
  })

  it('starts Radicale read-only on loopback, and gives up on a server that never answers', async () => {
    const container = await startRadicale(path.join(dir, 'rad'), 40999, dockerBin)
    const run = calls('docker').find((a) => a.includes('tomsquest/docker-radicale:latest')) as string[]
    assert.ok(run.includes('127.0.0.1:40999:5232'))
    assert.match(fs.readFileSync(path.join(dir, 'rad', 'radicale', 'config'), 'utf8'), /type = none/)
    await container.stop()
    await assert.rejects(waitFor('http://127.0.0.1:1/', 2, 1), /did not answer/)
  })

  it('fails on an undocumented difference and passes when all are documented', async () => {
    const other = await startDavServer()
    try {
      const expected = path.join(dir, 'radicale-expected.json')
      fs.writeFileSync(expected, '{}')
      const out: string[] = []
      const writer = { write: (s: string) => out.push(s) === 0 }
      const output = path.join(dir, 'diff.json')
      const args = [
        '--radicale',
        other.url,
        '--expected',
        expected,
        '--output',
        output,
        '--start-radicale',
        '--work',
        path.join(dir, 'rad2'),
      ]
      assert.equal(await radicaleMain(args, writer, dockerBin), 1)
      const diffs = JSON.parse(fs.readFileSync(output, 'utf8')) as { step: string }[]
      assert.ok(diffs.length > 0)
      fs.writeFileSync(
        expected,
        JSON.stringify(Object.fromEntries([...diffs.map((d) => [d.step, 'layout']), ['gone', 'now the same']])),
      )
      assert.equal(await radicaleMain(['--radicale', other.url, '--expected', expected], writer, dockerBin), 0)
      assert.match(out.at(-1) as string, /"same": \[\n {2}"gone"/)
    } finally {
      await other.close()
    }
  })
})
