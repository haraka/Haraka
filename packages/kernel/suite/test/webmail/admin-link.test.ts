import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type AdminLinks, adminLinks, isAdmin } from '../../src/webmail/admin-link.ts'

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

/** The links without the `todo` reader (a function: compared by what it answers). */
const withoutTodo = ({ account, admin }: AdminLinks) => ({ account, admin })

test('every user gets their own account page; admins also get the admin panel and its to-do count', async () => {
  const installed = { '/admin/config.json': { title: 'Admin', authUrl: '/auth', apiUrl: '/api/v1/' } }
  const operator = server({ ...installed, '/api/v1/me': { roles: ['operator'] } })
  assert.deepEqual(withoutTodo((await adminLinks('/admin/', operator)) as AdminLinks), {
    account: '/admin/#/me',
    admin: '/admin/',
  })
  assert.deepEqual(withoutTodo((await adminLinks('/admin', operator)) as AdminLinks), {
    account: '/admin/#/me',
    admin: '/admin',
  })
  const bare = server({
    '/admin/config.json': { apiUrl: '/api/v1' },
    '/api/v1/me': { roles: ['tenant-admin'] },
    '/api/v1/todo': { lists: 0, dns: 1, certificates: 0, total: 1 },
  })
  const links = (await adminLinks('/admin/', bare)) as AdminLinks
  assert.deepEqual(withoutTodo(links), { account: '/admin/#/me', admin: '/admin/' })
  assert.equal(await links.todo?.(), 1)
  const plain = { account: '/admin/#/me', admin: null, todo: null }
  assert.deepEqual(await adminLinks('/admin/', server({ ...installed, '/api/v1/me': { roles: [] } })), plain)
  assert.deepEqual(await adminLinks('/admin/', server({ ...installed, '/api/v1/me': {} })), plain)
  // signed out (401) still links the account page, which asks to sign in
  assert.deepEqual(await adminLinks('/admin/', server(installed)), plain)
})

test('the to-do count is null when the admin API cannot say (403, 404, no JSON, unreachable)', async () => {
  const installed = { '/admin/config.json': { apiUrl: '/api/v1/' }, '/api/v1/me': { roles: ['operator'] } }
  const read = async (answers: Record<string, unknown>) => (await adminLinks('/admin/', server(answers)))?.todo?.()
  assert.equal(await read({ ...installed, '/api/v1/todo': { total: 4 } }), 4)
  assert.equal(await read({ ...installed }), null)
  assert.equal(await read({ ...installed, '/api/v1/todo': { lists: 1 } }), null)
  const refuse = async (url: string): Promise<Response> =>
    url.endsWith('config.json')
      ? Response.json({ apiUrl: '/api/v1/' })
      : url.endsWith('/me')
        ? Response.json({ roles: ['operator'] })
        : new Response('no', { status: 403 })
  assert.equal(await (await adminLinks('/admin/', refuse))?.todo?.(), null)
  let calls = 0
  const down = async (url: string): Promise<Response> => {
    calls++
    if (url.endsWith('config.json')) return Response.json({ apiUrl: '/api/v1/' })
    if (url.endsWith('/me')) return Response.json({ roles: ['operator'] })
    throw new TypeError('Failed to fetch')
  }
  assert.equal(await (await adminLinks('/admin/', down))?.todo?.(), null)
  assert.equal(calls, 3)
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
