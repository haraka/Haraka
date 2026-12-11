import { ApiClient } from '../../../src/admin-ui/api.ts'
import { AuthClient } from '../../../src/admin-ui/auth.ts'
import { DirectoryApi } from '../../../src/admin-ui/directory.ts'
import { cookieFetch } from './http.ts'
import { OPERATOR } from './server.ts'

export const TENANT = { id: 'acme', name: 'Acme Inc', domain: 'acme.test' }
export const TENANT_ADMIN = { username: 'boss@acme.test', password: 'boss-password' }
export const USER = { username: 'worker@acme.test', password: 'worker-password' }

/** A tenant with a domain, a tenant admin and a plain user, created through the admin API as the operator. */
export async function seed(url: string): Promise<void> {
  const f = cookieFetch(url)
  const auth = new AuthClient(`${url}/auth`, f)
  await auth.login(OPERATOR)
  const dir = new DirectoryApi(new ApiClient({ base: `${url}/api/v1`, csrf: auth.csrf, fetch: f }))
  await dir.putTenant({ id: TENANT.id, name: TENANT.name })
  await dir.putDomain({ name: TENANT.domain, tenant: TENANT.id, kind: 'local' })
  for (const [u, roles] of [
    [TENANT_ADMIN, ['tenant-admin']],
    [USER, []],
  ] as const) {
    await dir.createPrincipal({
      name: u.username,
      emails: [u.username],
      tenant: TENANT.id,
      roles: [...roles],
      password: u.password,
    })
  }
  await auth.logout()
}
