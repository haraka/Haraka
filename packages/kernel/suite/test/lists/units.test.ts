import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import type { PrincipalId } from 'haraka/core'
import { archiveScript } from '../../src/lists/archive-script.ts'
import { hardBounce } from '../../src/lists/bounce.ts'
import { ListMessage, mailbox, phrase, prefixSubject } from '../../src/lists/message.ts'
import { listSettings, listSettingsDefaults } from '../../src/lists/settings.ts'
import { migrateLists } from '../../src/lists/store.ts'
import { LIST, openStore } from './support.ts'

const closers: (() => Promise<void>)[] = []
after(async () => {
  for (const c of closers) await c()
})

describe('ListMessage', () => {
  it('rewrites the header block and leaves the body bytes alone, CRLF or LF', () => {
    const body = Buffer.from([0xff, 0x0a, 0x41])
    const m = new ListMessage(Buffer.concat([Buffer.from('Subject: a\r\n  folded\r\nX-A: 1\r\nx-a: 2\r\n\r\n'), body]))
    assert.equal(m.get('subject'), 'a  folded')
    m.set('X-A', '3').add('X-B', 'é').remove('Subject')
    assert.deepEqual(
      Buffer.from(m.bytes('Top: 1\r\n')),
      Buffer.concat([Buffer.from('Top: 1\r\nX-A: 3\r\nX-B: é\r\n\r\n'), body]),
    )
    const lf = new ListMessage(Buffer.from('A: 1\nB: 2\n\nbody\n'))
    lf.set('C', '3')
    assert.equal(Buffer.from(lf.bytes('T: 0\r\n')).toString(), 'T: 0\nA: 1\nB: 2\nC: 3\n\nbody\n')
    assert.equal(Buffer.from(new ListMessage(Buffer.from('A: 1\r\n')).bytes()).toString(), 'A: 1\r\n')
    assert.equal(new ListMessage(Buffer.from('Latin: \xe9\r\n\r\n', 'latin1')).get('Latin'), '\xe9')
    assert.equal(new ListMessage(Buffer.from(' orphan\r\nnocolon\r\nA: 1\r\n\r\n')).get('A'), '1')
  })

  it('reads the author, writes phrases, and prefixes a Subject once', () => {
    assert.deepEqual(mailbox('=?utf-8?q?Zo=C3=AB?= <Zoe@Strict.test>'), { name: 'Zoë', address: 'zoe@strict.test' })
    assert.deepEqual(mailbox('plain@x.test'), { name: null, address: 'plain@x.test' })
    assert.equal(mailbox('undisclosed-recipients:;'), null)
    assert.equal(mailbox(undefined), null)
    assert.equal(phrase('Ann B'), 'Ann B')
    assert.equal(phrase('Ann "B" (x)'), '"Ann \\"B\\" (x)"')
    assert.equal(phrase('Zoë'), '=?UTF-8?B?Wm/Dqw==?=')
    assert.equal(prefixSubject('x', ''), 'x')
    assert.equal(prefixSubject(undefined, '[t]'), '[t]')
    assert.equal(prefixSubject('=?utf-8?q?=5Bt=5D_hi?=', '[t]'), '=?utf-8?q?=5Bt=5D_hi?=')
    assert.equal(prefixSubject('Re: [T] hi', '[t]'), 'Re: [T] hi')
  })

  it('counts only DSNs that report a permanent failure', () => {
    const dsn = (type: string, report: string) => {
      const raw = Buffer.from(`Content-Type: ${type}\r\n\r\n${report}`)
      return hardBounce(new ListMessage(raw), raw)
    }
    assert.equal(dsn('multipart/report; report-type=delivery-status', 'Action: failed\r\nStatus: 5.1.1\r\n'), true)
    assert.equal(dsn('multipart/report; report-type="delivery-status"', 'Action: failed\r\nStatus: 4.4.7\r\n'), false)
    assert.equal(
      dsn('multipart/report; report-type=disposition-notification', 'Action: failed\r\nStatus: 5.1.1\r\n'),
      false,
    )
    assert.equal(dsn('text/plain', 'Action: failed\r\nStatus: 5.1.1\r\n'), false)
  })
})

describe('listSettings', () => {
  const base = listSettingsDefaults(LIST.id)
  it('fills defaults and keeps the base for absent keys', () => {
    assert.equal(base.archive, false)
    const s = listSettings({ owners: ['Owner@Example.com', 'owner@example.com'], archive: true }, base)
    assert.deepEqual(s.owners, ['owner@example.com'])
    assert.equal(s.archive, true)
    assert.equal(listSettings({ archive: false }, s).archive, false)
    assert.equal(listSettings({}, s).archive, true)
    assert.equal(s.archiveAccess, 'off')
    assert.equal(listSettings({ archiveAccess: 'members' }, s).archiveAccess, 'members')
  })

  it('keeps a language: empty for the domain’s, else a locale; any French tag is fr-CA', () => {
    assert.equal(base.language, '')
    const fr = listSettings({ language: 'fr' }, base)
    assert.equal(fr.language, 'fr-CA')
    assert.equal(listSettings({ language: 'fr_CA' }, base).language, 'fr-CA')
    assert.equal(listSettings({ language: 'en-GB' }, fr).language, 'en')
    assert.equal(listSettings({}, fr).language, 'fr-CA')
    assert.equal(listSettings({ language: '' }, fr).language, '')
    for (const bad of ['de', 'french', ' ', null, 7, ['fr']])
      assert.throws(() => listSettings({ language: bad }, base), { code: 'LIST_INVALID', message: /^language: / })
  })

  it('refuses header injection, bad addresses and out-of-range values', () => {
    for (const bad of [
      { subjectPrefix: '[t]\r\nBcc: victim@x.test' },
      { description: 'a\nb' },
      { subjectPrefix: 'x'.repeat(65) },
      { owners: ['not an address'] },
      { owners: 'owner@example.com' },
      { moderators: Array.from({ length: 101 }, (_, i) => `m${i}@x.test`) },
      { archive: 'shared@example.com' },
      { archive: 'on' },
      { archiveAccess: 'everyone' },
      { post: 'everyone' },
      { replyTo: 'nobody' },
      { subscription: 'invite' },
      { maxSize: 10 },
      { maxSize: 1.5e9 },
      { maxSize: '1000' },
    ])
      assert.throws(() => listSettings(bad, base), { code: 'LIST_INVALID' })
  })
})

describe('ListStore', () => {
  it('migrates once, and refuses a newer schema', async () => {
    const { db, store } = await openStore()
    closers.push(() => db.close())
    await migrateLists(db)
    assert.equal(await store.secret(), await store.secret())
    await db.run('UPDATE list_schema_version SET version = 99')
    await assert.rejects(migrateLists(db), /newer than this build/)
  })

  it("upgrades a v1 database: the request-limit counters, then the held posts' sender names", async () => {
    const { db, store } = await openStore()
    closers.push(() => db.close())
    await store.hold({
      list: LIST.id,
      sender: 's@x.test',
      senderName: null,
      subject: 's',
      mailFrom: 's@x.test',
      remoteIp: null,
      bytes: Buffer.from('hi'),
    })
    await db.run('DROP TABLE list_kv')
    await db.run('ALTER TABLE list_held DROP COLUMN sender_name')
    await db.run('UPDATE list_schema_version SET version = 1')
    await migrateLists(db)
    assert.deepEqual(await db.all('SELECT key FROM list_kv'), [])
    assert.equal(Number((await db.all('SELECT version FROM list_schema_version'))[0]?.version), 3)
    assert.equal((await store.held(LIST.id))[0]?.senderName, null)
  })

  it('keeps settings, subscribers and held posts per list, and forgets them with the list', async () => {
    const { db, store } = await openStore()
    closers.push(() => db.close())
    const other = 'p-other' as PrincipalId
    await store.putSettings(listSettings({ subjectPrefix: '[a]' }, listSettingsDefaults(LIST.id)))
    await store.putSettings(listSettings({ subjectPrefix: '[b]' }, listSettingsDefaults(LIST.id)))
    await store.putSettings(listSettingsDefaults(other))
    assert.equal((await store.settings(LIST.id))?.subjectPrefix, '[b]')
    assert.deepEqual(
      (await store.lists()).map((s) => s.list),
      [other, LIST.id].sort(),
    )
    await store.setStatus(LIST.id, 'A@x.test', 'disabled')
    await store.setStatus(other, 'a@x.test', 'active')
    assert.equal(await store.removeSubscriber(other, 'a@x.test'), true)
    assert.equal(await store.removeSubscriber(other, 'a@x.test'), false)
    const held = await store.hold({
      list: LIST.id,
      sender: 's@x.test',
      senderName: 'S',
      subject: 's',
      mailFrom: 's@x.test',
      remoteIp: null,
      bytes: Buffer.from('hi'),
    })
    assert.equal(held.senderName, 'S')
    assert.equal((await store.getHeld(LIST.id, held.id))?.bytes.toString(), 'hi')
    assert.equal(await store.getHeld(other, held.id), null)
    assert.deepEqual(await store.takeHeld(other, held.id), null)
    assert.equal(await store.deleteList(LIST.id), true)
    assert.equal(await store.deleteList(LIST.id), false)
    assert.deepEqual(
      [await store.settings(LIST.id), await store.subscribers(LIST.id), await store.held(LIST.id)],
      [null, [], []],
    )
    assert.equal(await store.confirm('0'.repeat(32), 1000), null)
  })
})

describe('archive script', () => {
  it('reads the shipped script where the package has no ui/ sources', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lists-script-'))
    try {
      await writeFile(path.join(dir, 'archive.js'), 'shipped()')
      const script = await archiveScript(path.join(dir, 'missing.ts'), path.join(dir, 'archive.js'))
      assert.equal(Buffer.from(script).toString(), 'shipped()')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
