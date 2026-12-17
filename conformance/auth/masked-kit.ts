import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  DirectoryError,
  MASKED_ADJECTIVES,
  MASKED_NOUNS,
  MASKED_PER_HOUR,
  PENDING_TTL_MS,
  type SqlDb,
  SqlDirectory,
} from 'haraka-suite/auth'
import type { DomainName, PrincipalId } from 'haraka/core'
import type { KitTarget } from './directory-kit.ts'

const fastHash = { scrypt: { ln: 4, r: 8, p: 1 }, scramIterations: 4096 } as const

const rejectsCode = (p: Promise<unknown>, code: string) =>
  assert.rejects(p, (err: unknown) => err instanceof DirectoryError && err.code === code)

const WORDS = /^([a-z]+)\.([a-z]+)(\d{2,3})@primary\.example$/

/** Masked addresses (Fastmail's MaskedEmail model) on every SqlDb driver. */
export function maskedKit(name: string, target: KitTarget): void {
  describe(`masked kit: ${name}`, () => {
    /** A fresh directory with an account on primary.example and other.example; `random` replays `draws`. */
    async function setup(draws?: number[]) {
      const db: SqlDb = await target.open()
      const clock = { now: 1_700_000_000_000 }
      const dir = new SqlDirectory({
        db,
        ...fastHash,
        now: () => clock.now,
        ...(draws && { random: (n: number) => (draws.shift() ?? 0) % n }),
      })
      for (const d of ['primary.example', 'other.example'])
        await dir.admin.upsertDomain({ name: d as DomainName, tenant: null, kind: 'local' })
      const alice = await dir.admin.upsertPrincipal({
        kind: 'individual',
        name: 'alice',
        tenant: null,
        account: null,
        emails: ['alice@primary.example', 'alice@other.example'],
        disabled: false,
      })
      const bob = await dir.admin.upsertPrincipal({
        kind: 'individual',
        name: 'bob',
        tenant: null,
        account: null,
        emails: ['bob@primary.example'],
        disabled: false,
      })
      return { db, dir, clock, alice: alice.id, bob: bob.id, close: () => db.close() }
    }

    test('generation: two words and 2-3 digits on the primary domain, pending, server-set fields', async () => {
      const s = await setup()
      try {
        const m = await s.dir.masked.create(s.alice, { createdBy: 'test', description: 'Shop' })
        const parts = WORDS.exec(m.email)
        assert.ok(parts, m.email)
        assert.ok(MASKED_ADJECTIVES.includes(parts[1] as string))
        assert.ok(MASKED_NOUNS.includes(parts[2] as string))
        assert.ok(Number(parts[3]) >= 10 && Number(parts[3]) <= 999)
        assert.deepEqual(
          { ...m, id: '', email: '' },
          {
            id: '',
            email: '',
            principal: s.alice,
            state: 'pending',
            forDomain: '',
            description: 'Shop',
            url: null,
            createdBy: 'test',
            createdAt: s.clock.now,
            lastMessageAt: null,
          },
        )
        assert.deepEqual(await s.dir.masked.list(s.alice), [m])
        assert.deepEqual(await s.dir.masked.list(s.bob), [])
        const many = new Set<string>([m.email])
        for (let i = 0; i < 20; i++) many.add((await s.dir.masked.create(s.bob, { createdBy: 't' })).email)
        assert.equal(many.size, 21)
      } finally {
        await s.close()
      }
    })

    test('emailPrefix: Fastmail rules, then digits; a bad prefix or field is refused', async () => {
      const s = await setup([5])
      try {
        const m = await s.dir.masked.create(s.alice, { createdBy: 't', emailPrefix: 'shop_2' })
        assert.equal(m.email, 'shop_215@primary.example')
        for (const emailPrefix of ['', 'Shop', 'a-b', 'a.b', 'x'.repeat(62), 'é'])
          await rejectsCode(s.dir.masked.create(s.alice, { createdBy: 't', emailPrefix }), 'DIRECTORY_INVALID')
        assert.match(
          (await s.dir.masked.create(s.alice, { createdBy: 't', emailPrefix: 'x'.repeat(61) })).email,
          /^x{61}\d{2,3}@/,
        )
        await rejectsCode(s.dir.masked.create(s.alice, { createdBy: 't', description: 'a\nb' }), 'DIRECTORY_INVALID')
        await rejectsCode(s.dir.masked.create(s.alice, { createdBy: 't', url: 'u'.repeat(2049) }), 'DIRECTORY_INVALID')
        await rejectsCode(s.dir.masked.create(s.alice, { createdBy: 't', state: 'deleted' }), 'DIRECTORY_INVALID')
        await rejectsCode(s.dir.masked.create(s.alice, { createdBy: 't', state: 'nope' as never }), 'DIRECTORY_INVALID')
        await rejectsCode(s.dir.masked.create('nobody' as PrincipalId, { createdBy: 't' }), 'DIRECTORY_NOT_FOUND')
      } finally {
        await s.close()
      }
    })

    test('collision: a taken candidate is skipped; principals, aliases, lists, logins and subaddress bases count', async () => {
      // each candidate draws its digits (10 + draw), adjective and noun
      const s = await setup([0, 0, 0, 1, 0, 0, 2, 1, 0, 3, 0, 1])
      try {
        await s.dir.admin.upsertAlias({
          address: `${MASKED_ADJECTIVES[0]}.${MASKED_NOUNS[0]}10@primary.example`,
          targets: ['bob@primary.example'],
          tenant: null,
        })
        const first = await s.dir.masked.create(s.alice, { createdBy: 't' })
        assert.equal(first.email, `${MASKED_ADJECTIVES[0]}.${MASKED_NOUNS[0]}11@primary.example`)
        // the same draws again: both earlier candidates are taken now, by the alias and by `first`
        await rejectsCode(
          s.dir.admin.upsertPrincipal({
            kind: 'individual',
            name: 'carol',
            tenant: null,
            account: null,
            emails: [first.email],
            disabled: false,
          }),
          'DIRECTORY_CONFLICT',
        )
        await rejectsCode(
          s.dir.admin.upsertAlias({ address: first.email, targets: ['bob@primary.example'], tenant: null }),
          'DIRECTORY_CONFLICT',
        )
        // a domain cutting subaddresses at `.`: able.acorn12@ would be able@'s
        await s.dir.admin.upsertDomain({
          name: 'primary.example' as DomainName,
          tenant: null,
          kind: 'local',
          separators: '.+',
        })
        await s.dir.admin.upsertPrincipal({
          kind: 'list',
          name: MASKED_ADJECTIVES[1] as string,
          tenant: null,
          account: null,
          emails: [`${MASKED_ADJECTIVES[1]}@primary.example`],
          disabled: false,
        })
        const second = await s.dir.masked.create(s.alice, { createdBy: 't' })
        assert.equal(second.email, `${MASKED_ADJECTIVES[0]}.${MASKED_NOUNS[1]}13@primary.example`)
      } finally {
        await s.close()
      }
    })

    test('collision: no free candidate is DIRECTORY_CONFLICT', async () => {
      const s = await setup(Array(200).fill(0))
      try {
        await s.dir.masked.create(s.alice, { createdBy: 't', emailPrefix: 'same' })
        await rejectsCode(s.dir.masked.create(s.alice, { createdBy: 't', emailPrefix: 'same' }), 'DIRECTORY_CONFLICT')
      } finally {
        await s.close()
      }
    })

    test('domains: the primary by default; a domain setting allows or refuses', async () => {
      const s = await setup()
      try {
        const put = (name: string, maskedEmail?: boolean) =>
          s.dir.admin.upsertDomain({
            name: name as DomainName,
            tenant: null,
            kind: 'local',
            ...(maskedEmail === undefined ? {} : { maskedEmail }),
          })
        await put('primary.example', false)
        assert.equal((await s.dir.domain('primary.example'))?.maskedEmail, false)
        await rejectsCode(s.dir.masked.create(s.alice, { createdBy: 't' }), 'DIRECTORY_INVALID')
        await put('other.example', true)
        assert.equal((await s.dir.domain('other.example'))?.maskedEmail, true)
        assert.match((await s.dir.masked.create(s.alice, { createdBy: 't' })).email, /@other\.example$/)
        await rejectsCode(s.dir.masked.create(s.bob, { createdBy: 't' }), 'DIRECTORY_INVALID')
        await put('primary.example')
        assert.equal((await s.dir.domain('primary.example'))?.maskedEmail, undefined)
        assert.match((await s.dir.masked.create(s.alice, { createdBy: 't' })).email, /@primary\.example$/)
      } finally {
        await s.close()
      }
    })

    test('resolution: the owner with the masked state; destroyed and orphaned addresses stay taken as deleted', async () => {
      const s = await setup()
      try {
        await s.dir.admin.upsertDomain({
          name: 'primary.example' as DomainName,
          tenant: null,
          kind: 'local',
          catchAll: s.bob,
        })
        const m = await s.dir.masked.create(s.alice, { createdBy: 't' })
        const masked = async (address: string) => {
          const r = await s.dir.resolveAddress(address)
          return r.type === 'principal' ? { principal: r.principal.id, masked: r.masked, detail: r.detail } : r.type
        }
        assert.deepEqual(await masked(m.email.toUpperCase()), {
          principal: s.alice,
          masked: { id: m.id, state: 'pending' },
          detail: null,
        })
        assert.deepEqual(await masked(m.email.replace('@', '+tag@')), {
          principal: s.alice,
          masked: { id: m.id, state: 'pending' },
          detail: 'tag',
        })
        await s.dir.masked.destroy(s.alice, m.id)
        assert.deepEqual(await s.dir.masked.list(s.alice), [])
        assert.deepEqual(await masked(m.email), {
          principal: s.alice,
          masked: { id: m.id, state: 'deleted' },
          detail: null,
        })
        await rejectsCode(s.dir.masked.destroy(s.alice, m.id), 'DIRECTORY_NOT_FOUND')
        const kept = await s.dir.masked.create(s.alice, { createdBy: 't' })
        await s.dir.admin.deletePrincipal(s.alice)
        assert.deepEqual(await masked(kept.email), {
          principal: s.alice,
          masked: { id: kept.id, state: 'deleted' },
          detail: null,
        })
        assert.deepEqual(await masked('nobody@primary.example'), { principal: s.bob, masked: undefined, detail: null })
      } finally {
        await s.close()
      }
    })

    test('update: state, labels; never back to pending; only the owner', async () => {
      const s = await setup()
      try {
        const m = await s.dir.masked.create(s.alice, { createdBy: 't' })
        await s.dir.masked.update(s.alice, m.id, { state: 'pending', description: 'still pending' })
        const u = await s.dir.masked.update(s.alice, m.id, {
          state: 'disabled',
          description: 'Shop',
          forDomain: 'https://shop.example',
          url: 'pm://entry/1',
        })
        assert.deepEqual(
          [u.state, u.description, u.forDomain, u.url],
          ['disabled', 'Shop', 'https://shop.example', 'pm://entry/1'],
        )
        assert.deepEqual((await s.dir.masked.list(s.alice))[0], u)
        await rejectsCode(s.dir.masked.update(s.alice, m.id, { state: 'pending' }), 'DIRECTORY_INVALID')
        await rejectsCode(s.dir.masked.update(s.alice, m.id, { description: 'x'.repeat(256) }), 'DIRECTORY_INVALID')
        await rejectsCode(s.dir.masked.update(s.bob, m.id, { state: 'enabled' }), 'DIRECTORY_NOT_FOUND')
        assert.equal((await s.dir.masked.update(s.alice, m.id, { state: 'deleted', url: null })).url, null)
        assert.equal((await s.dir.masked.update(s.alice, m.id, { state: 'enabled' })).state, 'enabled')
      } finally {
        await s.close()
      }
    })

    test('received: pending becomes enabled; lastMessageAt; nothing for a destroyed one', async () => {
      const s = await setup()
      try {
        const m = await s.dir.masked.create(s.alice, { createdBy: 't' })
        await s.dir.masked.received(m.id, 42)
        const [after] = await s.dir.masked.list(s.alice)
        assert.deepEqual([after?.state, after?.lastMessageAt], ['enabled', 42])
        await s.dir.masked.update(s.alice, m.id, { state: 'disabled' })
        await s.dir.masked.received(m.id, 43)
        assert.deepEqual(
          (await s.dir.masked.list(s.alice)).map((x) => [x.state, x.lastMessageAt]),
          [['disabled', 43]],
        )
        const state = await s.dir.masked.state(s.alice)
        await s.dir.masked.destroy(s.alice, m.id)
        await s.dir.masked.received(m.id, 44)
        assert.deepEqual((await s.dir.masked.changes(s.alice, state, null)).destroyed, [m.id])
      } finally {
        await s.close()
      }
    })

    test('pending: destroyed a day after creation unless it took mail', async () => {
      const s = await setup()
      try {
        const idle = await s.dir.masked.create(s.alice, { createdBy: 't' })
        const used = await s.dir.masked.create(s.alice, { createdBy: 't' })
        await s.dir.masked.received(used.id, s.clock.now)
        const state = await s.dir.masked.state(s.alice)
        s.clock.now += PENDING_TTL_MS + 1
        const r = await s.dir.resolveAddress(idle.email)
        assert.equal(r.type === 'principal' && r.masked?.state, 'deleted')
        assert.deepEqual(
          (await s.dir.masked.list(s.alice)).map((m) => m.id),
          [used.id],
        )
        assert.deepEqual(await s.dir.masked.changes(s.alice, state, null), {
          oldState: state,
          newState: String(Number(state) + 1),
          hasMoreChanges: false,
          created: [],
          updated: [],
          destroyed: [idle.id],
        })
      } finally {
        await s.close()
      }
    })

    test('changes: created, updated, destroyed since a state; maxChanges stops at whole writes', async () => {
      const s = await setup()
      try {
        assert.equal(await s.dir.masked.state(s.alice), '0')
        const a = await s.dir.masked.create(s.alice, { createdBy: 't' })
        const s1 = await s.dir.masked.state(s.alice)
        const b = await s.dir.masked.create(s.alice, { createdBy: 't' })
        const c = await s.dir.masked.create(s.alice, { createdBy: 't' })
        await s.dir.masked.update(s.alice, a.id, { description: 'x' })
        await s.dir.masked.destroy(s.alice, c.id)
        const all = await s.dir.masked.changes(s.alice, s1, null)
        assert.deepEqual(
          { ...all, created: [...all.created].sort() },
          { oldState: s1, newState: '5', hasMoreChanges: false, created: [b.id], updated: [a.id], destroyed: [] },
        )
        assert.deepEqual((await s.dir.masked.changes(s.alice, '0', null)).created.length, 2)
        const page = await s.dir.masked.changes(s.alice, s1, 1)
        assert.deepEqual([page.newState, page.hasMoreChanges, page.created], ['2', true, [b.id]])
        assert.deepEqual(await s.dir.masked.changes(s.alice, '5', 10), {
          oldState: '5',
          newState: '5',
          hasMoreChanges: false,
          created: [],
          updated: [],
          destroyed: [],
        })
        for (const bad of ['x', '-1', '6', '1e3'])
          await rejectsCode(s.dir.masked.changes(s.alice, bad, null), 'DIRECTORY_INVALID')
        assert.equal(await s.dir.masked.state(s.bob), '0')
      } finally {
        await s.close()
      }
    })

    test('changes: one write over more than maxChanges addresses cannot be split', async () => {
      const s = await setup()
      try {
        await s.dir.masked.create(s.alice, { createdBy: 't' })
        await s.dir.masked.create(s.alice, { createdBy: 't' })
        s.clock.now += PENDING_TTL_MS + 1
        await rejectsCode(s.dir.masked.changes(s.alice, '2', 1), 'DIRECTORY_LIMIT')
      } finally {
        await s.close()
      }
    })

    test(`rate: ${MASKED_PER_HOUR} an hour per principal`, async () => {
      const s = await setup()
      try {
        for (let i = 0; i < MASKED_PER_HOUR; i++) await s.dir.masked.create(s.alice, { createdBy: 't' })
        await rejectsCode(s.dir.masked.create(s.alice, { createdBy: 't' }), 'DIRECTORY_LIMIT')
        await s.dir.masked.create(s.bob, { createdBy: 't' })
        s.clock.now += 3_600_001
        await s.dir.masked.create(s.alice, { createdBy: 't' })
      } finally {
        await s.close()
      }
    })
  })
}
