import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DirectoryError, migrate, openSqliteDb, SqlDirectory, seal, sealKey, unseal } from '#auth'

test('seal/unseal round trip; wrong key, tampering and a missing key fail; plain values pass through', () => {
  const key = sealKey('k1')
  const sealed = seal(key, 'JBSWY3DPEHPK3PXP')
  assert.match(sealed, /^enc1:[\w-]+\.[\w-]+\.[\w-]+$/)
  assert.notEqual(seal(key, 'JBSWY3DPEHPK3PXP'), sealed)
  assert.equal(unseal(key, sealed), 'JBSWY3DPEHPK3PXP')
  assert.equal(unseal(null, 'PLAIN'), 'PLAIN')
  assert.throws(() => unseal(sealKey('k2'), sealed), DirectoryError)
  assert.throws(() => unseal(null, sealed), /secret_key/)
  const tail = sealed.endsWith('AA') ? 'BB' : 'AA'
  assert.throws(() => unseal(key, `${sealed.slice(0, -2)}${tail}`), DirectoryError)
  const [iv, tag, ct] = sealed.slice('enc1:'.length).split('.') as [string, string, string]
  const shortTag = Buffer.from(tag, 'base64url').subarray(0, 4).toString('base64url')
  assert.throws(() => unseal(key, `enc1:${iv}.${shortTag}.${ct}`), DirectoryError)
})

test('the SQL directory stores TOTP secrets sealed when it has a key', async () => {
  const db = openSqliteDb(':memory:')
  await migrate(db)
  const key = sealKey('directory key')
  const dir = new SqlDirectory({ db, secretKey: key })
  const p = await dir.admin.upsertPrincipal({
    kind: 'individual',
    name: 'a',
    tenant: null,
    account: null,
    emails: [],
    disabled: false,
  })
  await dir.admin.setTotp(p.id, 'JBSWY3DPEHPK3PXP')
  const raw = (await db.all("SELECT secret FROM credentials WHERE kind = 'totp'"))[0]?.secret as string
  assert.match(raw, /^enc1:/)
  assert.equal(await dir.totp.secret(p.id), 'JBSWY3DPEHPK3PXP')
  await assert.rejects(new SqlDirectory({ db }).totp.secret(p.id), DirectoryError)
  await db.close()
})
