import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import type { Json } from '../jmap/matrix/world.ts'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'

// A webmail label is the keyword `$label.<slug>` on a message: the flag an IMAP client sees, through every command
// that carries flags.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-label-keywords-'))
const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
const LOGIN = 'alice@suite.test'
const PASSWORD = 'alice-password'
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail']
const mail = (n: number) =>
  `From: s@example.com\r\nTo: alice@suite.test\r\nSubject: label ${n}\r\nMessage-ID: <l${n}@x>\r\nDate: Mon, 02 Mar 2026 10:00:00 +0200\r\n\r\nbody\r\n`

describe('label keywords seen from IMAP and JMAP', () => {
  let server: Server
  let base: string
  let bearer: string
  let account: string
  let c: RawImap

  const jmap = async (...calls: [string, Record<string, unknown>, string][]) => {
    const res = await fetch(`${base}/jmap/api`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ using: USING, methodCalls: calls }),
    })
    assert.equal(res.status, 200)
    return ((await res.json()) as { methodResponses: [string, Json, string][] }).methodResponses
  }
  const jmapKeywords = async (subject: string) => {
    const [q, g] = await jmap(
      ['Email/query', { accountId: account, filter: { subject } }, 'q'],
      [
        'Email/get',
        { accountId: account, '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: ['keywords'] },
        'g',
      ],
    )
    assert.equal(q?.[1].ids.length, 1)
    return { id: q?.[1].ids[0] as string, keywords: g?.[1].list[0].keywords as Record<string, true> }
  }
  const flagsOf = async (command: string) => {
    const lines = await c.run(command)
    return lines.find((l) => /^\* \d+ FETCH/.test(l)) as string
  }

  before(async () => {
    const accounts = path.join(tmp, 'accounts.json')
    fs.writeFileSync(accounts, JSON.stringify({ accounts: [{ login: LOGIN, password: PASSWORD }] }))
    server = await createServer({
      config: {
        services: ['auth', 'store', 'jmap', 'imap'],
        me: 'mail.suite.test',
        ban: { main: { enabled: false } },
        tls: {
          main: {
            key: fs.readFileSync(path.join(fixtures, 'key.pem'), 'utf8'),
            cert: fs.readFileSync(path.join(fixtures, 'cert.pem'), 'utf8'),
          },
        },
        http: { main: { host: '127.0.0.1', port: 0 } },
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        imap: { main: { login_requires_tls: false }, listener: { imap: '127.0.0.1:0', imaps: '127.0.0.1:0' } },
        auth: {
          main: { scrypt_cost: 10, scram_iterations: 4096, plaintext_without_tls: true },
          directory: { path: path.join(tmp, 'directory.sqlite') },
          bootstrap: { accounts },
        },
      },
    })
    await server.listen()
    base = `http://127.0.0.1:${server.http?.port}`
    const token = await fetch(`${base}/auth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ username: LOGIN, password: PASSWORD }),
    })
    bearer = ((await token.json()) as { access_token: string }).access_token
    const session = (await (
      await fetch(`${base}/jmap/session`, { headers: { authorization: `Bearer ${bearer}` } })
    ).json()) as {
      primaryAccounts: Record<string, string>
    }
    account = session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
    c = new RawImap(server.listeners.find((l) => l.name === 'imap')?.port as number)
    await c.greeting
    assert.match((await c.run(`LOGIN ${LOGIN} ${PASSWORD}`)).at(-1) as string, / OK /)
    await c.run('CREATE Archive')
    for (const n of [1, 2]) assert.match((await c.run('APPEND INBOX', mail(n))).at(-1) as string, / OK /)
  })
  after(async () => {
    c?.close()
    await server?.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('a label set through JMAP is a flag in FLAGS and FETCH, lower case', async () => {
    const { id } = await jmapKeywords('label 1')
    const [set] = await jmap([
      'Email/set',
      { accountId: account, update: { [id]: { 'keywords/$label.factures': true } } },
      's',
    ])
    assert.deepEqual(set?.[1].updated, { [id]: null })
    const select = await c.run('SELECT INBOX')
    assert.match(select.find((l) => l.startsWith('* FLAGS')) as string, /\$label\.factures/)
    assert.match(await flagsOf('FETCH 1 FLAGS'), /FLAGS \(\$label\.factures( \\Recent)?\)/)
    assert.doesNotMatch(await flagsOf('FETCH 2 FLAGS'), /\$label/)
    assert.match(select.find((l) => l.includes('PERMANENTFLAGS')) as string, /\\\*/)
  })

  it('stays on the message through COPY and MOVE', async () => {
    assert.match((await c.run('COPY 1 Archive')).at(-1) as string, /OK \[COPYUID/)
    assert.match((await c.run('MOVE 1 Archive')).join('\n'), /OK/)
    await c.run('SELECT Archive')
    const flags = (await c.run('FETCH 1:* FLAGS')).filter((l) => /^\* \d+ FETCH/.test(l))
    assert.equal(flags.length, 2)
    for (const line of flags) assert.match(line, /\$label\.factures/)
    await c.run('SELECT INBOX')
  })

  it('set by IMAP in any case, it reads lower case in JMAP, and JMAP removes it again', async () => {
    assert.match(await flagsOf('STORE 1 +FLAGS ($Label.Home)'), /\$Label\.Home/)
    const { id, keywords } = await jmapKeywords('label 2')
    assert.deepEqual(keywords, { '$label.home': true })
    const [found] = await jmap(['Email/query', { accountId: account, filter: { hasKeyword: '$label.home' } }, 'q'])
    assert.deepEqual(found?.[1].ids, [id])
    const [set] = await jmap([
      'Email/set',
      { accountId: account, update: { [id]: { 'keywords/$label.home': null } } },
      's',
    ])
    assert.deepEqual(set?.[1].updated, { [id]: null })
    assert.doesNotMatch(await flagsOf('FETCH 1 FLAGS'), /label/i)
  })

  it('cleared by IMAP, it is gone in JMAP', async () => {
    const { id } = await jmapKeywords('label 1')
    await c.run('SELECT Archive')
    await c.run('STORE 1:* -FLAGS ($label.factures)')
    const [got] = await jmap(['Email/get', { accountId: account, ids: [id], properties: ['keywords'] }, 'g'])
    assert.deepEqual(got?.[1].list[0].keywords, {})
  })
})
