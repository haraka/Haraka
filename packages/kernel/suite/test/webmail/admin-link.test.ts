import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adminLinks, isAdmin } from '../../src/webmail/admin-link.ts'

test('operators and tenant admins are admins; other users are not', () => {
  assert.equal(isAdmin(['operator']), true)
  assert.equal(isAdmin(['tenant-admin']), true)
  assert.equal(isAdmin(['user', 'operator']), true)
  assert.equal(isAdmin([]), false)
  assert.equal(isAdmin(['user', 'Operator']), false)
  assert.equal(isAdmin(undefined), false)
})

/** The server's answers by URL; anything else is a 404. */
const server =
  (answers: Record<string, unknown>) =>
  async (url: string): Promise<Response> =>
    url in answers ? Response.json(answers[url]) : new Response('not found', { status: 404 })

test('every user gets their own account page; admins also get the admin panel', async () => {
  const installed = { '/admin/config.json': { title: 'Admin', authUrl: '/auth', apiUrl: '/api/v1/' } }
  const operator = server({ ...installed, '/api/v1/me': { roles: ['operator'] } })
  assert.deepEqual(await adminLinks('/admin/', operator), { account: '/admin/#/me', admin: '/admin/' })
  assert.deepEqual(await adminLinks('/admin', operator), { account: '/admin/#/me', admin: '/admin' })
  const bare = server({ '/admin/config.json': { apiUrl: '/api/v1' }, '/api/v1/me': { roles: ['tenant-admin'] } })
  assert.deepEqual(await adminLinks('/admin/', bare), { account: '/admin/#/me', admin: '/admin/' })
  const plain = { account: '/admin/#/me', admin: null }
  assert.deepEqual(await adminLinks('/admin/', server({ ...installed, '/api/v1/me': { roles: [] } })), plain)
  assert.deepEqual(await adminLinks('/admin/', server({ ...installed, '/api/v1/me': {} })), plain)
  // signed out (401) still links the account page, which asks to sign in
  assert.deepEqual(await adminLinks('/admin/', server(installed)), plain)
})

test('no links without an answering admin UI', async () => {
  const operator = { '/api/v1/me': { roles: ['operator'] } }
  assert.equal(await adminLinks('/admin/', server(operator)), null)
  assert.equal(await adminLinks('', server({ '/admin/config.json': { apiUrl: '/api/v1/' }, ...operator })), null)
  assert.equal(await adminLinks('/admin/', server({ '/admin/config.json': {} })), null)
  assert.equal(
    await adminLinks('/admin/', async () => {
      throw new TypeError('Failed to fetch')
    }),
    null,
  )
})
