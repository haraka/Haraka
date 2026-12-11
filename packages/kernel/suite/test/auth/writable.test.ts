import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PrincipalId, TenantId } from 'haraka/core'
import type { DirectoryAdmin, Principal } from 'haraka/sasl'
import { inWritableDirectory } from '../../src/auth/directory/writable.ts'

const principal = (id: string): Principal => ({
  id: id as PrincipalId,
  kind: 'individual',
  name: 'al',
  tenant: null as TenantId | null,
  account: null,
  emails: [],
  disabled: false,
})

test('inWritableDirectory reads every page of the name search', async () => {
  const pages: Record<string, { items: Principal[]; next: string | null }> = {
    '': { items: [principal('p-1')], next: 'al' },
    al: { items: [principal('p-2')], next: null },
  }
  const admin = {
    listPrincipals: async (q: { after?: string }) => pages[q.after ?? ''],
  } as unknown as DirectoryAdmin
  assert.equal(await inWritableDirectory(admin, principal('p-2')), true)
  assert.equal(await inWritableDirectory(admin, principal('ldap:1')), false)
})
