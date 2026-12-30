import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AcmeOrder } from '../../src/onboard/acme/index.ts'
import {
  type AcmeManagerLike,
  type CheckStatus,
  type DoctorCheck,
  type DoctorReport,
  failedOrders,
  type TodoCounts,
  todoMount,
} from '../../src/onboard/index.ts'
import type { VerifiedRequest } from '../../src/auth/index.ts'
import type { MaintenanceStatus } from '../../src/store-maintenance.ts'
import type { PrincipalId, TenantId } from 'haraka/core'
import type { DomainInfo, PrincipalRole } from 'haraka/sasl'

// `GET /api/v1/todo` through its mount, with the session verifier and the ACME manager as seams (the real s-auth
// and server are in test/admin-ui/todo.test.ts).

const PEOPLE: Readonly<Record<string, { readonly roles: readonly PrincipalRole[]; readonly tenant: string | null }>> = {
  operator: { roles: ['operator'], tenant: null },
  boss: { roles: ['tenant-admin'], tenant: 'acme' },
  worker: { roles: [], tenant: 'acme' },
}

/** `X-As` names who signed in (a made-up principal with those roles); without it there is no session. */
const verify = async (request: Request): Promise<VerifiedRequest> => {
  const who = PEOPLE[request.headers.get('x-as') ?? '']
  if (!who) return { ok: false, response: new Response(null, { status: 401 }) }
  const name = request.headers.get('x-as') as string
  const tenant = who.tenant as TenantId | null
  const principal = {
    id: name as PrincipalId,
    kind: 'individual' as const,
    name,
    tenant,
    account: null,
    emails: [],
    disabled: false,
    roles: who.roles,
  }
  return {
    ok: true,
    identity: {
      principal: name as PrincipalId,
      account: null,
      username: name,
      authzid: null,
      mechanism: 'BEARER',
      credential: 'token',
      tenant,
      domain: null,
    },
    principal,
    via: 'bearer',
    session: null,
    token: null,
  }
}

const check = (id: string, status: CheckStatus, required = true): DoctorCheck => ({
  id,
  status,
  found: [],
  message: '',
  required,
})
const report = (domain: string, ...checks: DoctorCheck[]): DoctorReport => ({
  domain,
  checkedAt: '2026-12-13T12:00:00.000Z',
  ok: !checks.some((c) => c.required && ['missing', 'wrong', 'error'].includes(c.status)),
  checks,
})
const TENANTS: Readonly<Record<string, string | null>> = {
  'acme.test': 'acme',
  'globex.test': 'globex',
  'gone.test': 'acme',
}
const directory = {
  domain: async (name: string): Promise<DomainInfo | null> =>
    name === 'gone.test' ? null : ({ name, tenant: TENANTS[name] ?? null, kind: 'local' } as DomainInfo),
}

const order = (id: string, names: string[], status: AcmeOrder['status'], createdAt: string): AcmeOrder => ({
  id,
  names,
  status,
  createdAt,
})

const NOW = Date.parse('2026-12-21T12:00:00Z')
const idle = { lastRunAt: null, lastOkAt: null, lastError: null, intervalMs: 3_600_000 }
/** The blob GC never ran; the files sweep failed its last run. */
const storage: MaintenanceStatus = {
  gc: idle,
  sweep: { lastRunAt: NOW - 1000, lastOkAt: NOW - 3_600_000, lastError: 'store process away', intervalMs: 3_600_000 },
}

async function todo(as: string | null, method = 'GET', path = '/api/v1/todo'): Promise<Response> {
  const mount = todoMount({
    reports: () => [
      report('acme.test', check('mx', 'missing')),
      report('fine.test', check('mx', 'ok')),
      report('advice.test', check('port25', 'warn', false)),
      report('waiting.test', { ...check('mx', 'ok'), visible: false, propagation: { minutes: 9 } }),
      report('gone.test', check('mx', 'missing')),
    ],
    verify,
    directory,
    acme: {
      orders: () => [
        order('old', ['mta-sts.acme.test'], 'invalid', '2026-12-01T00:00:00.000Z'),
        order('new', ['mta-sts.acme.test'], 'valid', '2026-12-02T00:00:00.000Z'),
        order('broken', ['mta-sts.globex.test'], 'invalid', '2026-12-02T00:00:00.000Z'),
      ],
    },
    held: () => ({
      heldLists: async () => [
        { list: 'l-1', address: 'announce@acme.test', held: 1 },
        { list: 'l-2', address: 'dev@acme.test', held: 1 },
      ],
    }),
    blocklists: async () => 3,
    maintenance: () => ({ status: async () => storage }),
    now: () => NOW,
    generatedPassword: async (principal) => principal === 'operator',
  })
  return mount.handle(
    new Request(`https://mail.example.test${path}`, { method, headers: as ? { 'x-as': as } : {} }),
    new AbortController().signal,
  )
}

const body = async (res: Response) => (await res.json()) as TodoCounts

test('an operator counts held posts per list, failing domains, failed certificate orders, blocklist listings and its generated password; advice, pending records and deleted domains do not count', async () => {
  const res = await todo('operator')
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await body(res), {
    lists: 2,
    heldLists: [
      { list: 'l-1', address: 'announce@acme.test', held: 1 },
      { list: 'l-2', address: 'dev@acme.test', held: 1 },
    ],
    dns: 1,
    certificates: 1,
    blocklists: 3,
    storage: 1,
    password: 1,
    video: 0,
    videoPages: [],
    total: 9,
  })
})

test("a tenant admin counts its own tenant's failing domains only; a plain user gets 403, no session 401", async () => {
  const boss = await todo('boss')
  assert.deepEqual(await body(boss), {
    lists: 0,
    heldLists: [],
    dns: 1,
    certificates: 0,
    blocklists: 0,
    storage: 0,
    password: 0,
    video: 0,
    videoPages: [],
    total: 1,
  })
  assert.equal((await todo('worker')).status, 403)
  assert.equal((await todo(null)).status, 401)
})

test('nothing else is served under the mount, and without the lists service nothing is held', async () => {
  assert.equal((await todo('operator', 'POST')).status, 405)
  assert.equal((await todo('operator', 'GET', '/api/v1/todo/lists')).status, 404)
  const bare = todoMount({ reports: () => [report('acme.test', check('mx', 'wrong'))], verify })
  const res = await bare.handle(
    new Request('https://mail.example.test/api/v1/todo', { headers: { 'x-as': 'operator' } }),
    new AbortController().signal,
  )
  assert.deepEqual(await body(res), {
    lists: 0,
    heldLists: [],
    dns: 1,
    certificates: 0,
    blocklists: 0,
    storage: 0,
    password: 0,
    video: 0,
    videoPages: [],
    total: 1,
  })
})

test('a failed order stops counting once a later order for one of its names succeeds', () => {
  const orders = [
    order('1', ['a.test', 'b.test'], 'invalid', '2026-12-01T00:00:00.000Z'),
    order('2', ['a.test', 'b.test'], 'valid', '2026-12-02T00:00:00.000Z'),
    order('3', ['c.test'], 'pending', '2026-12-02T00:00:00.000Z'),
    order('4', ['d.test', 'e.test'], 'invalid', '2026-12-03T00:00:00.000Z'),
    // retried, and failed again: the newest failure is the one to show
    order('5', ['d.test', 'e.test'], 'invalid', '2026-12-04T00:00:00.000Z'),
  ]
  const acme: Pick<AcmeManagerLike, 'orders'> = { orders: () => orders }
  assert.deepEqual(
    failedOrders(acme).map((o) => o.id),
    ['5'],
  )
})

test('with a directory that lists its domains, one listing serves every report', async () => {
  const calls: string[] = []
  const listing = {
    domain: async (name: string) => {
      calls.push(`domain ${name}`)
      return directory.domain(name)
    },
    admin: {
      listDomains: async () => {
        calls.push('list')
        return Object.entries(TENANTS)
          .filter(([name]) => name !== 'gone.test')
          .map(([name, tenant]) => ({ name, tenant, kind: 'local' }) as DomainInfo)
      },
    },
  }
  const reports = [
    report('acme.test', check('mx', 'missing')),
    report('globex.test', check('mx', 'missing')),
    report('gone.test', check('mx', 'missing')),
  ]
  const mount = todoMount({ reports: () => reports, verify, directory: listing as never })
  const res = await mount.handle(
    new Request('https://mail.example.test/api/v1/todo', { headers: { 'x-as': 'operator' } }),
    new AbortController().signal,
  )
  assert.deepEqual(await body(res), {
    lists: 0,
    heldLists: [],
    dns: 2,
    certificates: 0,
    blocklists: 0,
    storage: 0,
    password: 0,
    video: 0,
    videoPages: [],
    total: 2,
  })
  assert.deepEqual(calls, ['list'])
})

test("the pages that ask for video calls are the operator's count, with whose they are", async () => {
  const videoPages = async () => [
    { slug: 'alice-intro', owner: 'alice@acme.test' },
    { slug: 'bob-call', owner: 'bob@acme.test' },
  ]
  const mount = (as: string) =>
    todoMount({ reports: () => [], verify, video: () => ({ videoPages }) }).handle(
      new Request('https://mail.example.test/api/v1/todo', { headers: { 'x-as': as } }),
      new AbortController().signal,
    )
  const op = await body(await mount('operator'))
  assert.deepEqual(
    { video: op.video, videoPages: op.videoPages, total: op.total },
    {
      video: 2,
      videoPages: [
        { slug: 'alice-intro', owner: 'alice@acme.test' },
        { slug: 'bob-call', owner: 'bob@acme.test' },
      ],
      total: 2,
    },
  )
  // the pages of every account are the operator's business
  const boss = await body(await mount('boss'))
  assert.deepEqual({ video: boss.video, videoPages: boss.videoPages }, { video: 0, videoPages: [] })
})
