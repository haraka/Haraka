import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'node:test'
import type { TenantId } from '#core'
import { MAX_IMPORT_ROWS } from '../../src/suppression/http.ts'
import { readUnsubscribeToken, unsubscribeToken } from '../../src/suppression/token.ts'
import { type Booted, boot } from './support.ts'

const A = 'tenant-a' as TenantId

describe('suppression HTTP', () => {
  let dir: string
  let b: Booted
  let api: (p: string, init?: RequestInit) => Promise<Response>
  before(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-suppression-http-'))
    b = await boot(dir, { unsubscribe: { url: 'https://mail.sender.example/' } })
    api = (p, init = {}) =>
      fetch(`${b.http}/api/v1/suppression${p}`, {
        ...init,
        headers: { authorization: `Bearer ${b.server.adminToken}`, ...(init.headers as Record<string, string>) },
      })
  })
  after(async () => {
    await b.server.close()
    await fsp.rm(dir, { recursive: true, force: true })
  })

  it('needs the operator token', async () => {
    assert.equal((await fetch(`${b.http}/api/v1/suppression`)).status, 401)
  })

  it('adds, lists, and removes entries per tenant', async () => {
    const post = (tenant: string, body: unknown) =>
      api(`?tenant=${tenant}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      })
    const res = await post('tenant-a', { target: '<Jo@X.example>', expires: '2100-01-01T00:00:00Z' })
    assert.equal(res.status, 201)
    assert.deepEqual(await res.json(), {
      tenant: 'tenant-a',
      target: 'jo@x.example',
      reason: 'manual',
      source: 'admin',
      created: b.clock.t,
      expires: Date.parse('2100-01-01T00:00:00Z'),
    })
    assert.equal((await post('tenant-a', { target: 'y.example', reason: 'complaint', source: 'crm' })).status, 201)
    const numeric = (await (await post('tenant-a', { target: 'n@x.example', expires: 9e12 })).json()) as {
      expires: number
    }
    assert.equal(numeric.expires, 9e12)
    assert.equal((await api('/n%40x.example?tenant=tenant-a', { method: 'DELETE' })).status, 204)
    assert.equal((await api('/nonsense', { method: 'DELETE' })).status, 404)
    const malformed = await api('/a%E0%A4%A', { method: 'DELETE' })
    assert.equal(malformed.status, 400)
    assert.match(((await malformed.json()) as { error: string }).error, /not percent-encoded/)
    assert.equal((await post('', { target: 'own@x.example' })).status, 201)
    const listed = (await (await api('?tenant=tenant-a&limit=1')).json()) as {
      entries: { target: string }[]
      next: string
    }
    assert.deepEqual([listed.entries.map((e) => e.target), listed.next], [['jo@x.example'], 'jo@x.example'])
    const filtered = (await (await api('?tenant=tenant-a&reason=complaint&search=Y.EX')).json()) as {
      entries: { target: string }[]
    }
    assert.deepEqual(
      filtered.entries.map((e) => e.target),
      ['y.example'],
    )
    const after = (await (await api('?tenant=tenant-a&after=jo%40x.example')).json()) as {
      entries: { target: string }[]
    }
    assert.deepEqual(
      after.entries.map((e) => e.target),
      ['y.example'],
    )
    const own = (await (await api('')).json()) as { entries: { target: string }[] }
    assert.deepEqual(
      own.entries.map((e) => e.target),
      ['own@x.example'],
    )
    assert.equal((await api('/jo%40x.example', { method: 'DELETE' })).status, 404)
    assert.equal((await api('/jo%40x.example?tenant=tenant-a', { method: 'DELETE' })).status, 204)
    assert.deepEqual(await b.list.check(A, ['jo@x.example']), [null])
  })

  it('answers 400 to what it cannot take', async () => {
    const bad = async (p: string, init?: RequestInit) => {
      const res = await api(p, init)
      assert.equal(res.status, 400, p)
      return ((await res.json()) as { error: string }).error
    }
    assert.match(await bad('', { method: 'POST', body: 'not json' }), /JSON object/)
    assert.match(await bad('', { method: 'POST', body: '{}' }), /target is required/)
    assert.match(await bad('', { method: 'POST', body: '{"target":"x"}' }), /neither an address nor a domain/)
    assert.match(await bad('', { method: 'POST', body: '{"target":"a@b.c","reason":"spite"}' }), /reason must be/)
    assert.match(await bad('', { method: 'POST', body: '{"target":"a@b.c","expires":"soon"}' }), /not a time/)
    assert.match(await bad('?reason=spite'), /reason must be/)
    assert.match(await bad(`?tenant=${'t'.repeat(129)}`), /tenant is longer/)
    assert.match(await bad('/unsubscribe-url?address=nobody'), /address is required/)
    assert.match(await bad('/unsubscribe-url'), /address is required/)
    assert.equal((await api('/nothing', { method: 'PATCH' })).status, 404)
  })

  it('imports and exports CSV', async () => {
    const csv = [
      'target,reason,source,expires',
      'a@csv.example,bounce,,',
      '"b@csv.example",unsubscribe,shop,2100-01-01T00:00:00Z',
      'csv2.example',
      'not a target,manual',
      'c@csv.example,spite',
      '',
    ].join('\r\n')
    const res = await api('/import?tenant=csv', { method: 'POST', body: csv })
    assert.deepEqual(await res.json(), {
      added: 3,
      invalid: [
        { line: 4, error: 'not a target is neither an address nor a domain' },
        { line: 5, error: 'reason must be one of bounce, complaint, unsubscribe, manual' },
      ],
    })
    await b.list.add({
      tenant: 'csv' as TenantId,
      target: 'd@csv.example',
      reason: 'manual',
      source: '=HYPERLINK("x")',
    })
    const exported = await api('/export?tenant=csv')
    assert.equal(exported.headers.get('content-disposition'), 'attachment; filename="suppression-csv.csv"')
    const created = new Date(b.clock.t).toISOString()
    assert.equal(
      await exported.text(),
      [
        'target,reason,source,created,expires',
        `a@csv.example,bounce,import,${created},`,
        `b@csv.example,unsubscribe,shop,${created},2100-01-01T00:00:00.000Z`,
        `csv2.example,manual,import,${created},`,
        `d@csv.example,manual,"'=HYPERLINK(""x"")",${created},`,
        '',
      ].join('\r\n'),
    )
    assert.equal(await (await api('/export?tenant=none')).text(), 'target,reason,source,created,expires\r\n')
    assert.equal((await api('/export')).headers.get('content-disposition'), 'attachment; filename="suppression.csv"')
    const many = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `u${i}@x.example`).join('\n')
    assert.equal((await api('/import', { method: 'POST', body: many })).status, 400)
  })

  it('exports every page of a long list', async () => {
    for (let i = 0; i < 1001; i++)
      await b.list.add({ tenant: 'big' as TenantId, target: `u${i}@x.example`, reason: 'manual', source: 'x' })
    const lines = (await (await api('/export?tenant=big')).text()).trim().split('\r\n')
    assert.equal(lines.length, 1002)
  })

  it('one-click unsubscribe: GET shows a button, POST adds the entry (RFC 8058)', async () => {
    const res = await api('/unsubscribe-url?tenant=tenant-a&address=Fan@x.example')
    const { url } = (await res.json()) as { url: string }
    assert.match(url, /^https:\/\/mail\.sender\.example\/unsubscribe\/[\w-]+\.[\w-]+$/)
    const local = url.replace('https://mail.sender.example', b.http)
    const page = await fetch(local)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /fan@x\.example.*<form method="post">/s)
    assert.deepEqual(await b.list.check(A, ['fan@x.example']), [null])
    assert.equal((await fetch(local, { method: 'HEAD' })).status, 200)
    const done = await fetch(local, {
      method: 'POST',
      body: 'List-Unsubscribe=One-Click',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
    assert.equal(done.status, 200)
    assert.match(done.headers.get('content-security-policy') ?? '', /default-src 'none'/)
    const [entry] = await b.list.check(A, ['fan@x.example'])
    assert.deepEqual([entry?.reason, entry?.source], ['unsubscribe', 'unsubscribe'])
    // tenant isolation: the token unsubscribes from tenant-a's mail only
    assert.deepEqual(await b.list.check(null, ['fan@x.example']), [null])
    assert.equal((await fetch(local, { method: 'PUT' })).status, 405)
    const quoted = b.list.unsubscribeUrl(null, "o'brien@x.example").replace('https://mail.sender.example', b.http)
    assert.match(await (await fetch(quoted)).text(), /o&#39;brien@x\.example/)
  })

  it('refuses a token it did not mint, without escaping into the page', async () => {
    const token = b.list.unsubscribeUrl(null, 'a@x.example').split('/').pop() as string
    const [payload] = token.split('.')
    const forged = `${Buffer.from(JSON.stringify(['', 'victim@x.example'])).toString('base64url')}.${token.split('.')[1]}`
    for (const t of [forged, `${payload}`, `${token}.x`, 'x'.repeat(3000), `${payload}.AAAA`]) {
      const res = await fetch(`${b.http}/unsubscribe/${t}`, { method: 'POST' })
      assert.equal(res.status, 404, t.slice(0, 40))
    }
    assert.deepEqual(await b.list.check(null, ['victim@x.example']), [null])
  })
})

describe('suppression HTTP on a broken database', () => {
  it('answers 500, not 400, when the store fails', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-suppression-broken-'))
    const file = path.join(dir, 'broken.sqlite')
    const b = await boot(dir, { sqlite: { path: file } })
    try {
      const other = new DatabaseSync(file)
      other.exec('DROP TABLE suppression')
      other.close()
      const init = (body: string) => ({
        method: 'POST',
        body,
        headers: { authorization: `Bearer ${b.server.adminToken}` },
      })
      assert.equal((await fetch(`${b.http}/api/v1/suppression/import`, init('a@x.example'))).status, 500)
      assert.equal((await fetch(`${b.http}/api/v1/suppression`, init('{"target":"a@x.example"}'))).status, 500)
    } finally {
      await b.server.close()
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('unsubscribe tokens', () => {
  it('round-trip the tenant and address, and refuse what is not an address', () => {
    const t = unsubscribeToken('s', A, 'Me@X.example')
    assert.deepEqual(readUnsubscribeToken('s', t), { tenant: A, address: 'me@x.example' })
    assert.equal(readUnsubscribeToken('other secret', t), null)
    assert.deepEqual(readUnsubscribeToken('s', unsubscribeToken('s', null, 'a@x.example')), {
      tenant: null,
      address: 'a@x.example',
    })
    assert.equal(readUnsubscribeToken('s', unsubscribeToken('s', null, 'x.example')), null)
  })
})
