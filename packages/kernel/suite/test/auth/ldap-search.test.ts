import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import type { Principal } from 'haraka/sasl'
import { createLdapDirectory, DirectoryError, directoryPrincipals, type LdapDirectoryOptions } from '#auth'
import { type FakeEntry, type FakeLdap, startFakeLdap } from './fake-ldap.ts'

// Share dialogs and JMAP Principal/query page through `search`: the server's work for one page must grow with the
// page, not with the directory. Measured as the entries the server sends and the searches it answers.
const BASE = 'dc=example,dc=com'
const ADMIN = `cn=admin,${BASE}`
const PEOPLE = 600
const uid = (i: number) => `u${String(i).padStart(4, '0')}`
const ENTRIES: FakeEntry[] = [
  { dn: ADMIN, password: 'service-secret', attributes: {} },
  ...Array.from({ length: PEOPLE }, (_, i) => ({
    dn: `uid=${uid(i)},ou=people,${BASE}`,
    password: 'x',
    attributes: { objectClass: 'inetOrgPerson', uid: uid(i), mail: `${uid(i)}@example.com` },
  })),
  {
    dn: `cn=staff,ou=groups,${BASE}`,
    password: 'x',
    attributes: { objectClass: 'groupOfNames', cn: 'staff', member: `uid=${uid(0)},ou=people,${BASE}` },
  },
]
const ALL = PEOPLE + 1

let paged: FakeLdap
let unpaged: FakeLdap
before(async () => {
  paged = await startFakeLdap(ENTRIES)
  unpaged = await startFakeLdap(ENTRIES, { paging: false })
})
after(async () => {
  await paged.close()
  await unpaged.close()
})

const opened: { close(): Promise<void> }[] = []
after(async () => {
  for (const dir of opened) await dir.close()
})
const open = (ldap: FakeLdap, options: Partial<LdapDirectoryOptions> = {}) => {
  const dir = createLdapDirectory({
    url: ldap.url,
    bindDn: ADMIN,
    bindPassword: 'service-secret',
    baseDn: BASE,
    domains: ['example.com'],
    attributes: { id: null },
    ...options,
  })
  opened.push(dir)
  return dir
}

type Page = { readonly items: readonly Principal[]; readonly next: string | null }

/** The page scans a run makes the server answer (subtree searches from the base DN that found entries; the group
 * searches of hydration find none here), and the entries they sent. */
async function scans<T>(ldap: FakeLdap, run: () => Promise<T>): Promise<{ value: T; scans: number; sent: number }> {
  const from = ldap.ops.length
  const value = await run()
  const ops = ldap.ops.slice(from).filter((o) => o.op === 'search' && o.dn === BASE && (o.sent ?? 0) > 0)
  return { value, scans: ops.length, sent: ops.reduce((n, o) => n + (o.sent ?? 0), 0) }
}

async function walk(dir: ReturnType<typeof open>, limit: number, kind?: Principal['kind']) {
  const pages: Page[] = []
  let after: string | undefined
  do {
    const page = (await dir.search?.({ limit, ...(kind ? { kind } : {}), ...(after ? { after } : {}) })) as Page
    pages.push(page)
    after = page.next ?? undefined
  } while (after)
  return pages
}

describe('LDAP search', () => {
  test('reads a page from the server, not the directory', async () => {
    const dir = open(paged)
    const first = await scans(paged, async () => (await dir.search?.({ limit: 10 })) as Page)
    assert.equal(first.value.items.length, 10)
    assert.ok(first.sent <= 11, `${first.sent} entries sent for a page of 10 among ${ALL}`)
    assert.ok(first.value.next)
    const second = await scans(
      paged,
      async () => (await dir.search?.({ limit: 10, after: first.value.next as string })) as Page,
    )
    assert.ok(second.sent <= 11, `${second.sent} entries sent for the second page`)
    const ids = new Set([...first.value.items, ...second.value.items].map((p) => p.id))
    assert.equal(ids.size, 20)
  })

  test('a whole walk reads each entry once and returns each principal once', async () => {
    const dir = open(paged)
    const w = await scans(paged, () => walk(dir, 100))
    assert.equal(w.value.length, Math.ceil(ALL / 100))
    assert.equal(w.sent, ALL)
    const ids = w.value.flatMap((p) => p.items.map((i) => i.id))
    assert.equal(new Set(ids).size, ALL)
    assert.equal(w.value.at(-1)?.next, null)
    const alice = w.value.flatMap((p) => p.items).find((p) => p.name === uid(0))
    assert.equal(alice?.emails[0], `${uid(0)}@example.com`)
  })

  test('without paged results, a walk scans the directory once', async () => {
    const dir = open(unpaged)
    const w = await scans(unpaged, () => walk(dir, 100))
    assert.equal(w.scans, 1)
    assert.equal(w.sent, ALL)
    assert.equal(new Set(w.value.flatMap((p) => p.items.map((i) => i.id))).size, ALL)
  })

  test('caps a page at 500', async () => {
    const dir = open(paged)
    const page = await dir.search?.({ limit: 10_000 })
    assert.equal(page?.items.length, 500)
    const rest = await dir.search?.({ limit: 10_000, after: page?.next as string })
    assert.equal(rest?.items.length, ALL - 500)
    assert.equal(rest?.next, null)
  })

  test('filters by kind while it pages', async () => {
    const dir = open(paged)
    const groups = await dir.search?.({ kind: 'group' })
    assert.deepEqual(
      groups?.items.map((p) => [p.kind, p.name]),
      [['group', 'staff']],
    )
    assert.equal(groups?.next, null)
    const people = await walk(dir, 250, 'individual')
    assert.equal(people.flatMap((p) => p.items).filter((p) => p.kind === 'individual').length, PEOPLE)
    assert.deepEqual(await dir.search?.({ kind: 'shared' }), { items: [], next: null })
  })

  test('a cursor is single use, expires, and only a bounded number are kept', async () => {
    let now = 1_000_000
    const dir = open(paged, { now: () => now })
    const invalid = (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_INVALID'
    const first = (await dir.search?.({ limit: 1 })) as Page
    await dir.search?.({ limit: 1, after: first.next as string })
    await assert.rejects(dir.search?.({ limit: 1, after: first.next as string }) as Promise<Page>, invalid)
    await assert.rejects(dir.search?.({ limit: 1, after: 'never-issued' }) as Promise<Page>, invalid)
    const stale = (await dir.search?.({ limit: 1 })) as Page
    now += 10 * 60_000
    await assert.rejects(dir.search?.({ limit: 1, after: stale.next as string }) as Promise<Page>, invalid)
    // a server without paged results answers a walk at once, so its cursors hold no connection
    const answered = open(unpaged)
    const oldest = (await answered.search?.({ limit: 1 })) as Page
    for (let i = 0; i < 100; i++) await answered.search?.({ limit: 1 })
    await assert.rejects(answered.search?.({ limit: 1, after: oldest.next as string }) as Promise<Page>, invalid)
  })

  test('an unreachable server is DIRECTORY_UNAVAILABLE; an aborted search reads no further', async () => {
    const unavailable = (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_UNAVAILABLE'
    await assert.rejects(
      open(paged, { url: 'ldap://127.0.0.1:1', timeoutMs: 1000 }).search?.({}) as Promise<Page>,
      unavailable,
    )
    const dir = open(paged)
    const first = (await dir.search?.({ limit: 10 })) as Page
    const ac = new AbortController()
    ac.abort(new Error('gone away'))
    const from = paged.ops.length
    await assert.rejects(
      dir.search?.({ limit: 10, after: first.next as string }, ac.signal) as Promise<Page>,
      /gone away/,
    )
    assert.equal(paged.ops.length, from)
  })

  test('a server gone between pages is DIRECTORY_UNAVAILABLE', async () => {
    const gone = await startFakeLdap(ENTRIES)
    const dir = open(gone)
    const first = (await dir.search?.({ limit: 10 })) as Page
    await gone.close()
    await assert.rejects(
      dir.search?.({ limit: 10, after: first.next as string }) as Promise<Page>,
      (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_UNAVAILABLE',
    )
  })
})

describe('LDAP search work per request', () => {
  const searches = (ldap: FakeLdap, from: number) => ldap.ops.slice(from).filter((o) => o.op === 'search')

  test('a repeated walk reads its principals from the cache', async () => {
    const dir = open(paged)
    await walk(dir, 100)
    const from = paged.ops.length
    const again = await walk(dir, 100)
    assert.equal(new Set(again.flatMap((p) => p.items.map((i) => i.id))).size, ALL)
    const hydration = searches(paged, from).filter((o) => !(o.dn === BASE && (o.sent ?? 0) > 0))
    assert.equal(hydration.length, 0, `${hydration.length} searches to hydrate a walk seen before`)
  })

  test('the cache keeps the most recently used answers, up to its size', async () => {
    const dir = open(paged, { cacheSize: 4, userFilter: '(uid={login})' })
    for (let i = 0; i < 4; i++) assert.equal((await dir.lookup(uid(i)))?.name, uid(i))
    await dir.lookup(uid(0))
    await dir.lookup(uid(4))
    let from = paged.ops.length
    assert.equal((await dir.lookup(uid(0)))?.name, uid(0))
    assert.equal(searches(paged, from).length, 0, 'used just before the cap was reached: kept')
    from = paged.ops.length
    assert.equal((await dir.lookup(uid(1)))?.name, uid(1))
    assert.ok(searches(paged, from).length > 0, 'the least recently used: evicted')
  })

  test('hydrating a page keeps at most 16 searches in flight', async () => {
    const slow = await startFakeLdap(ENTRIES, { deferred: true })
    try {
      const page = (await open(slow).search?.({ limit: 100 })) as Page
      assert.equal(page.items.length, 100)
      assert.ok(slow.peakSearches <= 16, `${slow.peakSearches} searches in flight`)
      assert.ok(slow.peakSearches > 1, 'still concurrent')
    } finally {
      await slow.close()
    }
  })
})

describe('LDAP search connections', () => {
  const ids = (pages: readonly Page[]) => new Set(pages.flatMap((p) => p.items.map((i) => i.id)))
  const unavailable = (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_UNAVAILABLE'
  const invalid = (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_INVALID'

  test('overlapping walks each keep their own paged search', async () => {
    const dir = open(paged)
    const a: Page[] = [(await dir.search?.({ limit: 100 })) as Page]
    const b: Page[] = [(await dir.search?.({ limit: 100 })) as Page]
    while (a.at(-1)?.next || b.at(-1)?.next) {
      const lastA = a.at(-1) as Page
      if (lastA.next) a.push((await dir.search?.({ limit: 100, after: lastA.next })) as Page)
      const lastB = b.at(-1) as Page
      if (lastB.next) b.push((await dir.search?.({ limit: 100, after: lastB.next })) as Page)
    }
    assert.equal(ids(a).size, ALL)
    assert.equal(ids(b).size, ALL)
  })

  test('walks share at most 4 pooled connections; more walks wait for one', async () => {
    const slow = await startFakeLdap(ENTRIES, { deferred: true })
    try {
      const dir = open(slow)
      const walks = await Promise.all(Array.from({ length: 6 }, () => walk(dir, 100)))
      for (const w of walks) assert.equal(ids(w).size, ALL)
      assert.ok(slow.connections <= 5, `${slow.connections} connections: the service one and at most 4 for walks`)
      assert.ok(slow.peakConnections >= 3, 'walks run side by side')
    } finally {
      await slow.close()
    }
  })

  test('a walk waits for a connection; ending a search frees one', async () => {
    const dir = open(paged)
    const paused = await Promise.all(
      Array.from({ length: 4 }, async () => (await dir.search?.({ limit: 300 })) as Page),
    )
    const fifth: { page?: Page } = {}
    const waiting = Promise.resolve(dir.search?.({ limit: 300 })).then((p) => {
      fifth.page = p as Page
    })
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(fifth.page === undefined, true, 'all 4 connections hold a paused walk')
    dir.endSearch?.((paused[0] as Page).next as string)
    await waiting
    assert.equal(fifth.page?.items.length, 300)
    await assert.rejects(
      dir.search?.({ limit: 300, after: (paused[0] as Page).next as string }) as Promise<Page>,
      invalid,
    )
    const resumed = (await dir.search?.({ limit: 300, after: (paused[1] as Page).next as string })) as Page
    assert.equal(resumed.items.length, 300)
    dir.endSearch?.('never-issued')
  })

  test('a walk idle past its TTL gives its connection to a waiting walk', async () => {
    let now = 7_000_000
    const dir = open(paged, { now: () => now })
    const paused = await Promise.all(
      Array.from({ length: 4 }, async () => (await dir.search?.({ limit: 300 })) as Page),
    )
    now += 5 * 60_000
    const fifth = (await dir.search?.({ limit: 300 })) as Page
    assert.equal(fifth.items.length, 300)
    await assert.rejects(
      dir.search?.({ limit: 300, after: (paused[0] as Page).next as string }) as Promise<Page>,
      invalid,
    )
  })

  test('the wait for a connection is bounded', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 9_000_000 })
    const dir = open(paged, { now: () => Date.now() })
    await Promise.all(Array.from({ length: 4 }, () => dir.search?.({ limit: 300 })))
    const waiting = dir.search?.({ limit: 300 }) as Promise<Page>
    const failed = assert.rejects(
      waiting,
      (e: unknown) =>
        e instanceof DirectoryError && e.code === 'DIRECTORY_UNAVAILABLE' && /4 search connections/.test(e.message),
    )
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(29_999)
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
    let settled = false
    void waiting
      .catch(() => {})
      .finally(() => {
        settled = true
      })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(settled, false, 'still waiting just before the bound')
    t.mock.timers.tick(1)
    await failed
  })

  test('an aborted or failed walk returns its connection', async () => {
    const flaky = await startFakeLdap(ENTRIES)
    try {
      const dir = open(flaky)
      const firsts = await Promise.all(
        Array.from({ length: 4 }, async () => (await dir.search?.({ limit: 10 })) as Page),
      )
      const ac = new AbortController()
      ac.abort(new Error('gone away'))
      // each holds one entry past its first page: the next page needs the server
      for (const p of firsts.slice(0, 2))
        await assert.rejects(
          dir.search?.({ limit: 10, after: p.next as string }, ac.signal) as Promise<Page>,
          /gone away/,
        )
      flaky.failPaged = true
      for (const p of firsts.slice(2))
        await assert.rejects(dir.search?.({ limit: 10, after: p.next as string }) as Promise<Page>, unavailable)
      flaky.failPaged = false
      const again = await Promise.all(Array.from({ length: 4 }, () => walk(dir, 200)))
      for (const w of again) assert.equal(ids(w).size, ALL)
    } finally {
      await flaky.close()
    }
  })
})

describe('callers that stop early end their search', () => {
  test('a $group lookup reads one page and frees its connection', async () => {
    const teams = await startFakeLdap([
      { dn: ADMIN, password: 'service-secret', attributes: {} },
      ...Array.from({ length: 60 }, (_, i) => ({
        dn: `cn=team${i},ou=groups,${BASE}`,
        password: 'x',
        attributes: { objectClass: 'groupOfNames', cn: `team${i}`, member: `uid=nobody,${BASE}` },
      })),
      // a person per group name makes the login lookup ambiguous, so the lookup goes through the search
      ...Array.from({ length: 6 }, (_, i) => ({
        dn: `uid=team${i},ou=people,${BASE}`,
        password: 'x',
        attributes: { objectClass: 'inetOrgPerson', uid: `team${i}` },
      })),
    ])
    try {
      const dir = open(teams)
      const resolver = directoryPrincipals(dir)
      // more than one page of matches each time; five lookups need a fifth connection unless each ends its walk
      for (let i = 1; i <= 5; i++) assert.equal((await resolver.lookup(`$team${i}`))?.name, `team${i}`)
      assert.ok(teams.connections <= 2, `${teams.connections} connections: the service one and one for walks`)
      const page = await resolver.search({ tenant: null, limit: 10 })
      assert.ok(page.next)
      resolver.endSearch?.(page.next)
      await assert.rejects(
        resolver.search({ tenant: null, limit: 10, after: page.next }),
        (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_INVALID',
      )
    } finally {
      await teams.close()
    }
  })
})
