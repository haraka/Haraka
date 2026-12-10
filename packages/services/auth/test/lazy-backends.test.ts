import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { describe, it } from 'node:test'

const authUrl = new URL('../src/index.ts', import.meta.url).href

/** The backend libraries a fresh process loads to import @haraka/auth and then run `then`. */
const loaded = (then = ''): string[] =>
  JSON.parse(
    /\nloaded=(.*)\n/.exec(
      execFileSync(process.execPath, [
        '--input-type=module',
        '-e',
        `import module from 'node:module'
const loaded = new Set()
module.registerHooks({ resolve(specifier, context, next) { if (['pg', 'ldapts', 'jose'].includes(specifier)) loaded.add(specifier); return next(specifier, context) } })
const auth = await import(${JSON.stringify(authUrl)})
${then}
process.stdout.write('\\nloaded=' + JSON.stringify([...loaded].sort()) + '\\n')`,
      ]).toString(),
    )?.[1] as string,
  )

describe('@haraka/auth backends', () => {
  it('loads pg, ldapts and jose only for the backend that uses them', () => {
    assert.deepEqual(loaded(), [])
    assert.deepEqual(
      loaded(
        "auth.createLdapDirectory({ url: 'ldap://127.0.0.1:1', bindDn: 'cn=x', bindPassword: 'x', baseDn: 'dc=x', domains: ['x.test'] })",
      ),
      ['ldapts'],
    )
    assert.deepEqual(
      loaded("await auth.openPostgresDb({ connectionString: 'postgres://x:y@127.0.0.1:1/db' }).catch(() => {})"),
      ['pg'],
    )
    assert.deepEqual(
      loaded(
        "await auth.createOidcVerifier({ issuer: 'http://127.0.0.1:1', audience: 'a', fetch: async () => new Response('', { status: 500 }) }).verify('a.b.c').catch(() => {})",
      ),
      ['jose'],
    )
  })
})
