import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createServer, httpDispatchRef, type Server } from 'haraka'
import helloApi from '../plugins/hello_api.ts'

describe('hello_api', () => {
  let server: Server
  before(async () => {
    server = await createServer({
      config: {
        http: { main: { enabled: false } },
        log: { main: { level: 'emerg' } },
        hello_api: { main: { greeting: 'Hi' } },
        plugins: ['hello_api'],
      },
      plugins: [helloApi],
    })
  })
  after(() => server.close())

  const call = (path: string, init: RequestInit = {}, token = server.adminToken) =>
    server.services.get(httpDispatchRef)(
      new Request(`http://localhost/api/v1${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}` },
      }),
    )

  it('greets the name in the path', async () => {
    const response = await call('/x/hello/Ann')
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { message: 'Hi, Ann' })
  })

  it('refuses a caller without the admin token', async () => {
    assert.equal((await call('/x/hello/Ann', {}, 'wrong')).status, 401)
  })

  it('echoes a JSON object and refuses anything else', async () => {
    const ok = await call('/x/echo', { method: 'POST', body: '{"a":1}' })
    assert.deepEqual([ok.status, await ok.json()], [201, { a: 1 }])
    const bad = await call('/x/echo', { method: 'POST', body: 'nope' })
    assert.deepEqual([bad.status, await bad.json()], [400, { error: 'expected a JSON object' }])
  })
})
