import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DirectoryBackend, Principal } from '#auth'
import { type AccountId, createLogger, type PrincipalId } from 'haraka/core'
import { GroupwareError, type GroupwareErrorCode, type GroupwareService } from '#groupware'
import {
  DavError,
  davPrincipal,
  directoryDavAuthenticator,
  fromGroupwareError,
  parseDepth,
  readBody,
  viewBusy,
} from '#dav'
import type { SharingService } from '#store'
import { davFixture, davWorld } from './support.ts'

describe('fromGroupwareError', () => {
  it('maps every store code to a status', () => {
    const cases: [GroupwareErrorCode, number][] = [
      ['GW_NO_COLLECTION', 404],
      ['GW_NO_OBJECT', 404],
      ['GW_EXISTS', 405],
      ['GW_PRECONDITION', 412],
      ['GW_UID_CONFLICT', 403],
      ['GW_TOO_BIG', 403],
      ['GW_OVER_QUOTA', 507],
      ['GW_LIMIT', 507],
      ['GW_FORBIDDEN', 403],
      ['GW_NO_PERMISSION', 403],
      ['GW_UNAVAILABLE', 503],
      ['GW_BUSY', 503],
      ['GW_CORRUPT', 500],
    ]
    for (const [code, status] of cases)
      assert.equal(fromGroupwareError(new GroupwareError(code, 'x'), 'calendar').status, status, code)
    assert.equal(
      fromGroupwareError(new GroupwareError('GW_OVER_QUOTA', 'x'), 'addressbook').condition?.name,
      '{DAV:}quota-not-exceeded',
    )
    assert.equal(
      fromGroupwareError(new GroupwareError('GW_UNAVAILABLE', 'x'), 'addressbook').headers['retry-after'],
      '30',
    )
    assert.equal(fromGroupwareError(new GroupwareError('GW_BUSY', 'x'), 'calendar').headers['retry-after'], '1')
    assert.throws(() => fromGroupwareError(new Error('other'), 'calendar'), /other/)
  })
})

describe('request helpers', () => {
  it('refuses a body whose Content-Length is over the limit before reading it', async () => {
    const req = new Request('http://x/', { method: 'PUT', body: 'abcdef', headers: { 'content-length': '6' } })
    await assert.rejects(readBody(req, 3), (e: DavError) => e.status === 413)
    assert.equal((await readBody(new Request('http://x/'), 3)).byteLength, 0)
  })

  it('parses Depth', () => {
    assert.equal(parseDepth(' Infinity '), 'infinity')
    assert.equal(parseDepth(null), null)
    assert.throws(() => parseDepth('x'), DavError)
  })
})

describe('handler failures', () => {
  it('answers 500 for an unexpected error and 503 for an unavailable store', async () => {
    const broken = (err: Error) => ({
      groupware: {} as GroupwareService,
      sharing: {
        actor: async (principal: PrincipalId) => ({ principal, account: null, tenant: null, admin: null }),
        openGroupware: async () => Promise.reject(err),
      } as unknown as SharingService,
    })
    const f = davFixture({ world: broken(new Error('disk on fire')) })
    assert.equal(
      (await f.request('PROPFIND', '/dav/addressbooks/acct-alice/default/', { headers: { depth: '0' } })).status,
      500,
    )
    assert.ok(f.lines.some((l) => /PROPFIND \S+ failed/.test(l) && /\[dav-/.test(l)))
    const g = davFixture({ world: broken(new GroupwareError('GW_UNAVAILABLE', 'store away', { temporary: true })) })
    const res = await g.request('PROPFIND', '/dav/addressbooks/acct-alice/default/', { headers: { depth: '0' } })
    assert.equal(res.status, 503)
    assert.equal(res.headers.get('retry-after'), '30')
  })

  it('keeps a bounded set of open account stores, closing the least recently used, and never a failed open', async () => {
    const world = davWorld()
    const sharing = world.sharing
    const openGroupware = sharing.openGroupware.bind(sharing)
    let opened = 0
    let closed = 0
    let failNext = false
    sharing.openGroupware = async (...args: Parameters<typeof openGroupware>) => {
      if (failNext) {
        failNext = false
        throw new Error('store down')
      }
      opened++
      const view = await openGroupware(...args)
      const close = view.close.bind(view)
      view.close = async () => {
        closed++
        await close()
      }
      return view
    }
    const f = davFixture({ maxOpenAccounts: 1, world })
    const status = async (user: string) =>
      (await f.request('PROPFIND', `/dav/addressbooks/acct-${user}/default/`, { user, headers: { depth: '0' } })).status
    for (const user of ['alice', 'alice', 'bob', 'alice']) assert.equal(await status(user), 207)
    await new Promise((r) => setImmediate(r))
    assert.deepEqual([opened, closed], [3, 2])
    failNext = true
    assert.notEqual(await status('bob'), 207)
    assert.equal(await status('bob'), 207)
    assert.equal(opened, 4)
  })
})

describe('authentication', () => {
  const principal = (over: Partial<Principal> = {}): Principal => ({
    id: 'p1' as PrincipalId,
    kind: 'individual',
    name: 'alice',
    tenant: null,
    account: 'a1' as AccountId,
    emails: ['alice@x.test'],
    disabled: false,
    ...over,
  })

  it('maps directory principals, refusing those without an account', () => {
    assert.deepEqual(davPrincipal(principal()), {
      id: 'p1',
      account: 'a1',
      name: 'alice',
      displayName: 'alice',
      emails: ['alice@x.test'],
    })
    assert.equal((davPrincipal(principal({ account: null })) as Response).status, 403)
    assert.equal((davPrincipal(principal({ disabled: true })) as Response).status, 403)
  })

  it('checks Basic against the directory, over TLS unless allowed', async () => {
    const noMailbox = principal({ id: 'p2' as PrincipalId, account: null })
    const directory = {
      lookup: async (login: string) => (login === 'alice' ? principal() : login === 'nomail' ? noMailbox : null),
      principal: async (id: PrincipalId) => (id === 'p1' ? principal() : id === 'p2' ? noMailbox : null),
      verifyPassword: async (_id: PrincipalId, pw: string) => ({ ok: pw === 'pw' }),
    } as unknown as DirectoryBackend
    let insecure = false
    const auth = directoryDavAuthenticator(directory, () => insecure, createLogger({ sinks: [] }, { scope: 'boot' }))
    const basic = (cred: string) =>
      new Request('http://x/', { headers: { authorization: `Basic ${Buffer.from(cred).toString('base64')}` } })
    const secure = { ip: '192.0.2.1', secure: true }
    const plain = { ip: '192.0.2.1', secure: false }
    assert.equal((await auth(basic('alice:pw'), secure, undefined)).ok, true)
    assert.equal((await auth(basic('alice:no'), secure, undefined)).ok, false)
    assert.equal((await auth(basic('bob:pw'), secure, undefined)).ok, false)
    assert.equal((await auth(basic('nocolon'), secure, undefined)).ok, false)
    const nomail = await auth(basic('nomail:pw'), secure, undefined)
    assert.equal(!nomail.ok && nomail.response.status, 403)
    assert.equal((await auth(new Request('http://x/'), secure, undefined)).ok, false)
    assert.equal((await auth(basic('alice:pw'), plain, undefined)).ok, false)
    insecure = true
    assert.equal((await auth(basic('alice:pw'), plain, undefined)).ok, true)
  })
})

describe('viewBusy', () => {
  it('groups periods by FBTYPE in linear time (300,000 periods)', () => {
    // copying the list per period would take minutes here: the test timeout catches it
    const periods = Array.from({ length: 300_000 }, (_, i) => ({
      start: i * 1000,
      end: i * 1000 + 500,
      freeBusy: i % 2 ? 'BUSY' : 'BUSY-TENTATIVE',
    }))
    const busy = viewBusy(periods)
    assert.equal(busy.get('BUSY')?.length, 150_000)
    assert.deepEqual(busy.get('BUSY-TENTATIVE')?.[1], [2000, 2500])
  })
})
