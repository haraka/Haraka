import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { type AuthCliIo, runAuthCli } from '#auth'
import { runDmarcCli } from '../../src/dmarc/cli.ts'
import { gzipMail, xmlFixture, zipMail } from './support.ts'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dmarc-cli-'))
fs.mkdirSync(path.join(root, 'config'))
fs.writeFileSync(path.join(root, 'config', 'auth.ini'), '[main]\nscrypt_cost=10\nscram_iterations=4096\n')
after(() => fs.rmSync(root, { recursive: true, force: true }))

async function run(cli: (argv: readonly string[], io: AuthCliIo) => Promise<number>, ...args: string[]) {
  let out = ''
  let err = ''
  const code = await cli(['-c', root, ...args], {
    out: (t) => {
      out += t
    },
    err: (t) => {
      err += t
    },
  })
  return { code, out, err }
}
const auth = (...args: string[]) => run(runAuthCli, ...args)
const dmarc = (...args: string[]) => run(runDmarcCli, ...args)
const eml = (name: string, bytes: Uint8Array) => {
  const file = path.join(root, name)
  fs.writeFileSync(file, bytes)
  return file
}

test('domain --dmarc-reports: set on add, changed with domain set, kept by other changes, shown by domain list', async () => {
  assert.equal(
    (await auth('domain', 'add', 'example.com', '--dmarc-reports', 'on')).out.split('\n')[0],
    'added domain example.com (dmarc-reports on)',
  )
  assert.equal((await auth('domain', 'add', 'plain.example')).out.split('\n')[0], 'added domain plain.example')
  assert.match(
    (await auth('domain', 'list')).out,
    /^example\.com\tlocal\tseparators \+ \(default\)\tdmarc-reports on$/m,
  )
  assert.equal(
    (await auth('domain', 'set', 'example.com', '--separators', '-')).out,
    'example.com: separators -, dmarc-reports on\n',
  )
  assert.equal(
    (await auth('domain', 'set', 'example.com', '--dmarc-reports', 'off')).out,
    'example.com: separators -\n',
  )
  assert.equal(
    (await auth('domain', 'set', 'plain.example', '--dmarc-reports', 'on')).out,
    'plain.example: separators + (default), dmarc-reports on\n',
  )
  const bad = await auth('domain', 'set', 'plain.example', '--dmarc-reports', 'maybe')
  assert.equal(bad.code, 2)
  assert.match(bad.err, /^--dmarc-reports must be on or off\n/)
  assert.match(
    (await auth('domain', 'set', 'plain.example')).err,
    /^domain set: --separators, --language or --dmarc-reports is required\n/,
  )
  assert.match((await auth('--help')).out, /domain set <name> .*\[--dmarc-reports on\|off\]/)
  assert.equal((await auth('domain', 'set', 'example.com', '--dmarc-reports', 'on')).code, 0)
})

test('haraka dmarc import reads saved mails into the domain that has the switch on, once each', async () => {
  const google = eml('google.eml', zipMail(xmlFixture('google')))
  const yahoo = eml('yahoo.eml', gzipMail(xmlFixture('yahoo')))
  const other = eml('other.eml', gzipMail(xmlFixture('wrong-policy-domain')))
  const sub = eml('sub.eml', gzipMail(xmlFixture('subdomain')))
  const junk = eml('junk.eml', Buffer.from('Subject: lunch\r\n\r\nhi\r\n'))
  const first = await dmarc('import', google, yahoo, other, sub, junk)
  assert.equal(first.code, 1)
  assert.deepEqual(first.out.split('\n'), [
    `${google}: stored google.com 13573046641949384531 for example.com, 3 records`,
    `${yahoo}: stored Yahoo 1767139200.5873451092 for example.com, 2 records`,
    `${other}: no domain with dmarc-reports on is, or is the parent of, other.example`,
    `${sub}: stored Sub Reporter sub-1 for mail.example.com, 1 records`,
    `${junk}: not read: not-a-report: no report attachment`,
    '3 stored, 0 duplicate, 2 not stored',
    '',
  ])
  const again = await dmarc('import', google)
  assert.deepEqual(again, {
    code: 0,
    out: `${google}: duplicate google.com 13573046641949384531 for example.com, 3 records\n0 stored, 1 duplicate, 0 not stored\n`,
    err: '',
  })
  assert.equal((await dmarc('import', path.join(root, 'nope.eml'))).code, 1)
})

test('haraka dmarc summary: totals, pass rate, the busiest sources, the reporters', async () => {
  const s = await dmarc('summary', 'Example.com', '--days', '36500')
  assert.equal(s.code, 0)
  const lines = s.out.split('\n')
  assert.equal(lines[0], 'example.com, last 36500 days: 3 reports, 177 messages, 98.3% aligned')
  assert.match(lines[1] as string, /aligned 174, failing 3, unknown 0; none 174, quarantine 3, reject 0/)
  assert.match(lines[2] as string, /^ {2}203\.0\.113\.7\t170\taligned 170\tfailing 0\texample\.com,mail\.example\.com$/)
  assert.ok(lines.some((l) => l === '  reporter google.com\t1 reports\t161 messages'))
  assert.match(
    (await dmarc('summary', 'nobody.example')).out,
    /^nobody\.example, last 30 days: 0 reports, 0 messages, no result aligned\n/,
  )
})

test('import keeps a report for the most specific domain that has the switch on', async () => {
  assert.equal((await auth('domain', 'add', 'mail.example.com', '--dmarc-reports', 'on')).code, 0)
  const sub = eml('sub2.eml', gzipMail(xmlFixture('subdomain')))
  assert.match((await dmarc('import', sub)).out, /duplicate Sub Reporter sub-1 for mail\.example\.com/)
})

test('usage: unknown commands, missing arguments, a bad --days, help', async () => {
  for (const args of [
    [],
    ['import'],
    ['summary'],
    ['summary', 'a', 'b'],
    ['nope'],
    ['summary', 'a', '--days', '0'],
    ['summary', 'a', '--days', 'x'],
  ])
    assert.equal((await dmarc(...args)).code, 2, args.join(' '))
  assert.equal((await dmarc('--bogus')).code, 2)
  const help = await dmarc('--help')
  assert.equal(help.code, 0)
  assert.match(help.out, /^usage: haraka dmarc \[-c <dir>\] <command>\n/)
})
