import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { DirectoryError, domainKey, migrate, normalizeLogin, openSqliteDb, SqlDirectory, splitAddress } from '#auth'
import type { DomainName } from 'haraka/core'

/** Domains and addresses reach one directory record in every form: U-label, A-label, any case, NFC or NFD. */

const A = 'xn--bcher-kva.example'
const FORMS = ['bücher.example', 'BÜCHER.Example', 'bu\u0308cher.example', A, A.toUpperCase()]

const db = openSqliteDb(':memory:')
const dir = new SqlDirectory({ db })
before(async () => {
  await migrate(db)
  await dir.admin.upsertDomain({ name: 'bücher.example' as DomainName, tenant: null, kind: 'local' })
  await dir.admin.upsertPrincipal({
    kind: 'individual',
    name: 'anna',
    tenant: null,
    account: null,
    emails: ['Anna@BÜCHER.example'],
    disabled: false,
  })
})
after(() => db.close())

describe('keys', () => {
  it('domainKey and splitAddress give the A-label for every form', () => {
    for (const form of FORMS) {
      assert.equal(domainKey(form), A, form)
      assert.deepEqual(splitAddress(`Anna@${form}`), { local: 'anna', domain: A }, form)
      assert.equal(normalizeLogin(` Anna@${form} `), `anna@${A}`, form)
    }
  })

  it('a name that is no domain keeps its lower-case text and a login keeps its case folding', () => {
    assert.equal(domainKey('Corp'), 'corp')
    assert.equal(normalizeLogin('Anna'), 'anna')
  })
})

describe('the directory', () => {
  it('stores the domain once, as the A-label', async () => {
    assert.deepEqual(
      (await dir.admin.listDomains({})).map((d) => d.name),
      [A],
    )
  })

  it('reads and resolves every form of a domain and of an address', async () => {
    for (const form of FORMS) {
      assert.equal((await dir.domain(form))?.name, A, form)
      assert.equal((await dir.lookup(`ANNA@${form}`))?.name, 'anna', form)
      const r = await dir.resolveAddress(`anna@${form}`)
      assert.equal(r.type, 'principal', form)
    }
    assert.deepEqual((await dir.lookup('anna'))?.emails, [`anna@${A}`])
  })

  it('stores alias targets as A-label addresses', async () => {
    await dir.admin.upsertAlias({ address: 'help@bücher.example', targets: ['Anna@BÜCHER.example'], tenant: null })
    assert.deepEqual(await dir.alias(`help@${A}`), [`anna@${A}`])
    const r = await dir.resolveAddress('help@bücher.example')
    assert.equal(r.type, 'alias')
  })

  it('refuses a bad domain with the reason', async () => {
    for (const [name, reason] of [
      ['ex ample.com', /not allowed/],
      [`${'a'.repeat(64)}.example`, /limit is 63/],
      ['xn--a.example', /not a valid internationalized label/],
    ] as const) {
      await assert.rejects(
        dir.admin.upsertDomain({ name: name as DomainName, tenant: null, kind: 'local' }),
        (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_INVALID' && reason.test(e.message),
        name,
      )
    }
  })

  it('deletes a domain by another form of its name', async () => {
    await dir.admin.upsertDomain({ name: 'münchen.example' as DomainName, tenant: null, kind: 'relay' })
    await dir.admin.deleteDomain('MÜNCHEN.example' as DomainName)
    assert.equal(await dir.domain('xn--mnchen-3ya.example'), null)
  })
})
