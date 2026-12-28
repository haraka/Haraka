import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type Collection, groupwareParser, indexWindow } from '#groupware'
import { type ExportRecord, listAll, readJson } from '#retention'
import { waitFor } from '@haraka/testing'
import { ALICE, raw, setup } from './support.ts'

/** The files of a tar archive by name; every entry here has a name that fits the ustar header. */
function untar(bytes: Uint8Array): Map<string, string> {
  const out = new Map<string, string>()
  for (let at = 0; at + 512 <= bytes.length && bytes[at] !== 0; ) {
    const field = (from: number, to: number) =>
      Buffer.from(bytes.subarray(at + from, at + to))
        .toString()
        .replace(/\0.*/s, '')
    const size = Number.parseInt(field(124, 136), 8)
    out.set(field(0, 100), Buffer.from(bytes.subarray(at + 512, at + 512 + size)).toString())
    at += 512 + Math.ceil(size / 512) * 512
  }
  return out
}

describe('retention API', () => {
  it('validates policies and holds, answers 404, 405 and 409', async () => {
    const t = await setup()
    try {
      const bad = async (method: string, route: string, body: unknown, detail: RegExp, status = 400) => {
        const r = await t.api(method, route, body)
        assert.equal(r.status, status, JSON.stringify(r.body))
        if (r.body) assert.match(r.body.detail ?? r.body.type, detail)
      }
      const ok = { scope: { type: 'install' }, mailbox: { type: 'all' }, days: 30 }
      await bad('POST', '/policies', 'not json', /must be JSON/)
      await bad('GET', '/policies/%E0', undefined, /malformed percent-encoding/)
      await bad('POST', '/policies', [], /JSON object/)
      await bad('POST', '/policies', { ...ok, scope: 1 }, /scope: an object/)
      await bad('POST', '/policies', { ...ok, scope: { type: 'galaxy' } }, /install, tenant or principal/)
      await bad('POST', '/policies', { ...ok, scope: { type: 'tenant', tenant: 'nope' } }, /no tenant nope/)
      await bad('POST', '/policies', { ...ok, scope: { type: 'tenant', tenant: '' } }, /scope.tenant: 1 to 256/)
      await bad('POST', '/policies', { ...ok, scope: { type: 'principal', principal: 'ghost' } }, /no principal ghost/)
      await bad('POST', '/policies', { ...ok, mailbox: 'Trash' }, /mailbox: an object/)
      await bad('POST', '/policies', { ...ok, mailbox: { type: 'role', role: 'Spam' } }, /mailbox.role: one of/)
      await bad('POST', '/policies', { ...ok, mailbox: { type: 'role', role: 7 } }, /mailbox.role/)
      await bad('POST', '/policies', { ...ok, mailbox: { type: 'x' } }, /all, role or name/)
      await bad('POST', '/policies', { ...ok, days: 0 }, /days: an integer/)
      await bad('POST', '/policies', { ...ok, days: 1.5 }, /days: an integer/)
      await bad('POST', '/policies', { ...ok, archive: 'yes' }, /archive: true or false/)
      const created = await t.api('POST', '/policies', { ...ok, mailbox: { type: 'role', role: '\\junk' } })
      assert.deepEqual(created.body.mailbox, { type: 'role', role: '\\Junk' })
      const named = await t.api('POST', '/policies', { ...ok, mailbox: { type: 'name', name: ' Lists/haraka ' } })
      assert.deepEqual(named.body.mailbox, { type: 'name', name: 'Lists/haraka' })
      await bad('POST', '/policies', { ...ok, mailbox: { type: 'role', role: 'Junk' } }, /covers that scope/, 409)
      await bad('PUT', `/policies/${named.body.id}`, { ...ok, mailbox: { type: 'role', role: 'Junk' } }, /covers/, 409)
      const updated = await t.api('PUT', `/policies/${named.body.id}`, {
        ...ok,
        mailbox: named.body.mailbox,
        days: 9,
        archive: true,
      })
      assert.deepEqual(
        [updated.body.days, updated.body.archive, updated.body.createdAt],
        [9, true, named.body.createdAt],
      )
      assert.equal((await t.api('GET', `/policies/${named.body.id}`)).body.days, 9)
      assert.equal((await t.api('GET', '/policies')).body.items.length, 2)
      await bad('PATCH', `/policies/${named.body.id}`, undefined, /method-not-allowed/, 405)
      await bad('PATCH', '/policies', undefined, /method-not-allowed/, 405)
      assert.equal((await t.api('DELETE', `/policies/${named.body.id}`)).status, 204)
      await bad('GET', `/policies/${named.body.id}`, undefined, /no policy/, 404)

      await bad('POST', '/holds', { scope: { type: 'install' }, reason: 'r' }, /tenant or principal/)
      await bad(
        'POST',
        '/holds',
        { scope: { type: 'principal', principal: 'team@one.test' }, reason: 'r' },
        /has no mailbox/,
      )
      await bad('POST', '/holds', { scope: { type: 'tenant', tenant: 't1' } }, /reason: 1 to 1024/)
      await bad('POST', '/holds', 'x', /must be JSON/)
      await bad('PUT', '/holds', {}, /method-not-allowed/, 405)
      await bad('GET', '/holds/none', undefined, /no hold/, 404)
      const hold = await t.api('POST', '/holds', { scope: { type: 'tenant', tenant: 't1' }, reason: 'r' })
      await bad('GET', `/holds/${hold.body.id}/other`, undefined, /not-found/, 404)
      await bad('GET', `/holds/${hold.body.id}/release`, undefined, /method-not-allowed/, 405)

      await bad('POST', '/runs', 'x', /must be JSON/)
      await bad('PUT', '/runs', {}, /method-not-allowed/, 405)
      await bad('GET', '/runs/none', undefined, /no run none/, 404)
      await bad('DELETE', '/runs/none', undefined, /method-not-allowed/, 405)
      await bad('GET', '/nowhere', undefined, /not-found/, 404)
      await bad('POST', '/exports', { principal: 'ghost' }, /no principal "ghost"/)
      await bad('POST', '/exports', {}, /no principal ""/)
      await bad('POST', '/exports', { principal: 'team@one.test' }, /has no mailbox/)
      await bad('PUT', '/exports', {}, /method-not-allowed/, 405)
      await bad('DELETE', '/exports/x', undefined, /method-not-allowed/, 405)
      await bad('GET', '/exports/x', undefined, /no export x/, 404)
      assert.equal((await t.api('GET', '/audit?limit=nope')).status, 200)
    } finally {
      await t.close()
    }
  })

  it('starts a run with 202 and reports it running, then done, or failed', async () => {
    const t = await setup()
    try {
      const started = await t.api('POST', '/runs', { dryRun: true })
      assert.equal(started.status, 202)
      assert.deepEqual(Object.keys(started.body).sort(), ['dryRun', 'id', 'startedAt', 'status', 'trigger'])
      assert.deepEqual([started.body.status, started.body.trigger, started.body.dryRun], ['running', 'admin', true])
      assert.equal((await t.api('GET', `/runs/${started.body.id}`)).body.status, 'running')
      const done = await waitFor(async () => {
        const r = await t.api('GET', `/runs/${started.body.id}`)
        return r.body.status === 'done' && r.body
      }, 'the run')
      assert.deepEqual([done.id, done.dryRun, typeof done.finishedAt], [started.body.id, true, 'number'])

      const policies = t.retention.state.policies
      t.retention.state.policies = async () => Promise.reject(new Error('archive away'))
      const broken = await t.api('POST', '/runs', {})
      const failed = await waitFor(async () => {
        const r = await t.api('GET', `/runs/${broken.body.id}`)
        return r.body.status === 'failed' && r.body
      }, 'the failure')
      assert.deepEqual(failed, { id: broken.body.id, status: 'failed', error: 'archive away' })
      t.retention.state.policies = policies
    } finally {
      await t.close()
    }
  })

  it('a second run while one is in progress is refused', async () => {
    const t = await setup()
    try {
      const first = t.retention.run({ trigger: 'admin', dryRun: true, actor: 'x' })
      assert.equal((await t.api('POST', '/runs', {})).status, 409)
      await first
    } finally {
      await t.close()
    }
  })

  it('exports a mailbox, calendars and held copies with a manifest', async () => {
    const t = await setup()
    try {
      const alice = await t.open(ALICE)
      await t.append(alice, 'INBOX', 1, 2)
      await t.append(alice, 'Sent', 3)
      const gw = await t.groupware.open(ALICE)
      const book = ((await gw.collectionByName('addressbook', 'default')) as Collection).id
      const card = Buffer.from('BEGIN:VCARD\r\nVERSION:4.0\r\nUID:c1\r\nFN:C\r\nEND:VCARD\r\n')
      await gw.put(
        book,
        'c1.vcf',
        card,
        groupwareParser.parseObject('addressbook', card, 'c1.vcf', { window: indexWindow(t.now()) }),
        {
          precondition: { type: 'none' },
          contentType: 'text/vcard',
          origin: { via: 'admin', session: null, principal: null },
        },
      )
      const hold = await t.api('POST', '/holds', {
        scope: { type: 'principal', principal: 'alice@one.test' },
        reason: 'r',
      })
      const sent = await t.box(alice, 'Sent')
      await alice.store(sent, { ranges: [[1, 1]] }, { op: 'add', flags: ['\\Deleted'] }, null, {
        protocol: 'imap',
        session: null,
      })
      await alice.expunge(sent, null, { protocol: 'imap', session: null })
      await t.api('POST', `/holds/${hold.body.id}/release`)

      const started = await t.api('POST', '/exports', { principal: 'alice@one.test' })
      assert.equal(started.status, 202)
      assert.equal(started.body.status, 'running')
      assert.equal(started.body.location, `memory/exports/${started.body.id}/`)
      let done: ExportRecord | null = null
      await waitFor(async () => {
        done = (await t.api('GET', `/exports/${started.body.id}`)).body
        return done?.status === 'done'
      }, 'the export')
      const rec = done as unknown as ExportRecord
      assert.deepEqual([rec.messages, rec.objects, rec.held], [2, 1, 1])
      const manifest = (await readJson(t.archive, `exports/${rec.id}/manifest.json`)) as {
        mailboxes: { name: string; messages: { file: string }[] }[]
        objects: { file: string }[]
        held: string[]
      }
      const inbox = manifest.mailboxes.find((m) => m.name === 'INBOX')
      assert.equal(
        Buffer.from((await t.archive.get(inbox?.messages[1]?.file as string)) as Uint8Array).toString(),
        raw(2),
      )
      assert.equal(
        Buffer.from((await t.archive.get(manifest.objects[0]?.file as string)) as Uint8Array).toString(),
        card.toString(),
      )
      assert.equal(manifest.held.length, 2)
      assert.equal((await listAll(t.archive, `exports/${rec.id}/held/`)).length, 2)
      assert.equal((await t.api('GET', '/exports')).body.items[0].id, rec.id)
      assert.equal(t.counts.get('retention_exports_total{"result":"done"}'), 1)

      const res = await t.retention.handle(new Request(`http://admin/api/v1/retention/exports/${rec.id}/download`))
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('content-type'), 'application/x-tar')
      assert.equal(
        res.headers.get('content-disposition'),
        `attachment; filename="export-alice=40one.test-${rec.id}.tar"`,
      )
      const files = untar(new Uint8Array(await res.arrayBuffer()))
      const own = (key: string) => key.slice(`exports/${rec.id}/`.length)
      const everything = [
        ...manifest.held,
        ...manifest.objects.map((o) => o.file),
        ...manifest.mailboxes.flatMap((m) => m.messages.map((x) => x.file)),
      ].map(own)
      everything.push('manifest.json')
      assert.deepEqual([...files.keys()].sort(), everything.sort())
      assert.equal(files.get(own(inbox?.messages[1]?.file ?? '')), raw(2))
      assert.equal(files.get(own(manifest.objects[0]?.file ?? '')), card.toString())
      const trail = (await t.api('GET', '/audit')).body.items as { action: string; target: string }[]
      assert.ok(trail.some((a) => a.action === 'export-download' && a.target === rec.id))

      const get = (route: string, method = 'GET') =>
        t.retention.handle(new Request(`http://admin/api/v1/retention/exports${route}`, { method }))
      assert.equal((await get('/nope/download')).status, 404)
      assert.equal((await get('/..%2F..%2Fstate%2Fpolicies/download')).status, 404)
      assert.equal((await get(`/${rec.id}/files`)).status, 404)
      assert.equal((await get(`/${rec.id}/download/x`)).status, 404)
      assert.equal((await get(`/${rec.id}/download`, 'POST')).status, 405)
    } finally {
      await t.close()
    }
  })

  it('a failing export is recorded as failed', async () => {
    const t = await setup()
    try {
      const get = t.store.open
      t.store.open = async () => {
        throw new Error('store away')
      }
      const started = await t.api('POST', '/exports', { principal: 'carol@three.test' })
      await waitFor(async () => (await t.api('GET', `/exports/${started.body.id}`)).body.status === 'failed', 'failure')
      assert.equal((await t.api('GET', `/exports/${started.body.id}`)).body.error, 'store away')
      const download = await t.api('GET', `/exports/${started.body.id}/download`)
      assert.equal(download.status, 409)
      assert.equal(download.body.type, 'not-done')
      t.store.open = get
    } finally {
      await t.close()
    }
  })
})
