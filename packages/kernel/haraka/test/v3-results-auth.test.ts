import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it, mock } from 'node:test'
import { waitFor } from '@haraka/testing'
import * as constants from '@haraka/constants'
import ResultStore from '@haraka/results'
import {
  b64,
  greeted,
  injected,
  installCorpusPlugin,
  installModule,
  installV3Core,
  installNpmPlugin,
  linkDependency,
  noRedis,
  redisServer,
  removeRoot,
  sendMessage,
  serve,
  taken,
} from './v3-results-support.ts'

/**
 * What v3's auth_base wrote on a login (`auth` and `relay`, at connection scope) against what a session writes, and
 * the v3 plugins that read it: karma's awards 160 to 162 and haraka-plugin-resque.
 */
// auth_base answers with v3's OK, a global once a plugin loads
constants.import(globalThis)
const authBase = createRequire(import.meta.url)('../plugins/auth/auth_base.js')

/** v3's own check_user against a connection with v3's result store: the entries it leaves. */
async function v3Login(pluginName: string, user: string, password: string, method = 'PLAIN') {
  const quiet = { logdebug() {}, loginfo() {}, logerror() {}, lognotice() {} }
  const connection = {
    ...quiet,
    notes: {} as Record<string, unknown>,
    relaying: false,
    results: new ResultStore(quiet as never) as InstanceType<typeof ResultStore>,
    respond: (_code: number, _message: string, done?: () => void) => done?.(),
    reset_transaction: (done: () => void) => done(),
    auth_results: () => '',
  }
  const plugin = {
    ...authBase,
    name: pluginName,
    timeout: 30,
    blankout_password: true,
    get_plain_passwd: (u: string, _c: unknown, cb: (pw: string | null) => void) => cb(u === user ? 'hunter2' : null),
  }
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const done = new Promise((resolve) => plugin.check_user(resolve, connection, [user, password], method))
    mock.timers.runAll()
    await done
  } finally {
    mock.timers.reset()
  }
  return { relaying: connection.relaying, auth: connection.results.get('auth'), relay: connection.results.get('relay') }
}

const karmaIni = (redisPort: number) => `[redis]
host=127.0.0.1
port=${redisPort}

[result_awards]
160 = auth | fail | match | auth | -4 | Authentication failure
161 = auth/auth_base | fail | match | auth | -4 | Authentication failure
162 = auth | pass | match | auth | 9 | Authentication success
999 = sentinel | fail | equals | done | 0
`

// as v3 plugins that offer AUTH on a private network did: without STARTTLS, which karma's public-address sessions need
const passwdPlugin = `exports.register = function () {
  this.inherits('auth/auth_base')
  this.users = this.config.get('auth_passwd.json')
}
exports.hook_capabilities = function (next, connection) {
  connection.capabilities.push('AUTH PLAIN LOGIN')
  connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
  next()
}
exports.get_plain_passwd = function (user, connection, cb) {
  cb(Object.hasOwn(this.users, user) ? this.users[user] : null)
}
`
const flatFile = '[core]\nmethods=PLAIN,LOGIN\n[users]\nbob=hunter2\n'

let redis: Awaited<ReturnType<typeof redisServer>> | undefined
before(async () => {
  if (!noRedis) redis = await redisServer()
  installV3Core()
  linkDependency('haraka-plugin-redis')
  linkDependency('haraka-plugin-karma')
  linkDependency('redis')
  linkDependency('@redis')
  installNpmPlugin('auth-passwd', passwdPlugin)
})
after(async () => {
  await redis?.stop()
  removeRoot()
})

type Producer = 'auth-passwd' | 'auth/flat_file'

/** A public-address session: a wrong password, then the right one, then a message; what the stores held after it. */
async function session(producer: Producer) {
  const { server } = await serve({
    plugins: ['redis', 'karma', producer],
    files: {
      'redis.ini': `[server]\nhost=127.0.0.1\nport=${redis?.port}\n`,
      'karma.ini': karmaIni(redis?.port ?? 0),
      'auth.ini': '[main]\nplaintext_without_tls=true\n',
      'auth_passwd.json': JSON.stringify({ bob: 'hunter2' }),
      'auth_flat_file.ini': flatFile,
    },
  })
  try {
    const c = injected(server)
    await c.read()
    await c.send('EHLO client.test')
    assert.match(await c.send(`AUTH PLAIN ${b64('\0bob\0wrong')}`), /^535 /)
    assert.match(await c.send(`AUTH PLAIN ${b64('\0bob\0hunter2')}`), /^235 /)
    assert.match(await sendMessage(c, 'bob@example.com', 'friend@far.test'), /^250 /)
    await c.send('QUIT')
    const message = taken[0]
    assert.ok(message)
    const karma = await waitFor(() => {
      const k = message.session.get('karma')
      return (k?.awards as string[] | undefined)?.includes('999') && k
    }, 'karma to see the last result')
    return {
      auth: message.session.get('auth') as Record<string, unknown>,
      relay: message.session.get('relay') as Record<string, unknown>,
      awards: [...(karma.awards as string[])].filter((a) => a !== '999').sort(),
    }
  } finally {
    await server.close()
  }
}

describe('auth and relay entries: a v3 auth plugin from npm', { skip: noRedis }, () => {
  it('the login leaves what auth_base wrote: pass, method, user, and the relay grant', async () => {
    const v3 = await v3Login('auth-passwd', 'bob', 'hunter2')
    const now = await session('auth-passwd')
    assert.equal(v3.relaying, true)
    assert.deepEqual(v3.auth?.pass, ['auth-passwd'])
    for (const key of ['pass', 'method', 'user'] as const) assert.deepEqual(now.auth[key], v3.auth?.[key], key)
    assert.deepEqual(now.relay.pass, v3.relay?.pass)
  })

  it('a wrong password leaves fail `<plugin>/<method>`', async () => {
    const v3 = await v3Login('auth-passwd', 'bob', 'wrong')
    const now = await session('auth-passwd')
    assert.deepEqual(v3.auth?.fail, ['auth-passwd/PLAIN'])
    assert.deepEqual(now.auth.fail, v3.auth?.fail)
  })

  it('karma awards 160 for the failure and 162 for the success, as it did with v3', async () => {
    const now = await session('auth-passwd')
    assert.deepEqual(now.awards, ['160', '162'])
  })
})

describe('auth and relay entries: native SMTP AUTH (the flat_file plugin)', () => {
  it('writes the same entries; the source it names is auth/sasl', { skip: noRedis }, async () => {
    const now = await session('auth/flat_file')
    assert.deepEqual(now.auth.pass, ['auth/sasl'])
    assert.deepEqual(now.auth.fail, ['auth/sasl/PLAIN'])
    assert.equal(now.auth.method, 'PLAIN')
    assert.equal(now.auth.user, 'bob')
    assert.deepEqual(now.relay.pass, ['auth/sasl'])
    assert.deepEqual(now.awards, ['160', '162'])
  })

  it('counts wrong logins: an unknown user fails, an aborted exchange does not', async () => {
    const { server } = await serve({
      plugins: ['auth/flat_file'],
      files: { 'auth.ini': '[main]\nplaintext_without_tls=true\n', 'auth_flat_file.ini': flatFile },
    })
    try {
      const c = injected(server)
      await c.read()
      await c.send('EHLO client.test')
      assert.match(await c.send(`AUTH PLAIN ${b64('\0nobody\0hunter2')}`), /^535 /)
      assert.match(await c.send('AUTH LOGIN'), /^334 /)
      assert.match(await c.send('*'), /^501 /)
      assert.match(await c.send(`AUTH PLAIN ${b64('\0bob\0hunter2')}`), /^235 /)
      assert.match(await sendMessage(c, 'bob@example.com', 'friend@far.test'), /^250 /)
      const auth = taken[0]?.session.get('auth')
      assert.deepEqual(auth?.fail, ['auth/sasl/PLAIN'])
      assert.deepEqual(auth?.pass, ['auth/sasl'])
    } finally {
      await server.close()
    }
  })
})

interface Post {
  readonly url: string
  readonly data: Record<string, unknown>
}
const posts: Post[] = []
;(globalThis as Record<symbol, unknown>)[Symbol.for('resque.posts')] = posts

describe("auth entry: haraka-plugin-resque reads `connection.results.get('auth')?.user`", () => {
  const queueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-resque-'))
  before(() => {
    installModule(
      'axios',
      "exports.post = async (url, data) => { globalThis[Symbol.for('resque.posts')].push({ url, data }) }",
    )
    installCorpusPlugin('resque')
  })
  after(() => fs.rmSync(queueDir, { recursive: true, force: true }))

  async function send(login: [string, string] | null) {
    posts.length = 0
    const { server, port } = await serve({
      tls: 'starttls',
      plugins: ['resque'],
      files: {
        'resque.json': JSON.stringify({
          main: { auth_methods: 'PLAIN,LOGIN', queue_dir: queueDir, api_url: 'http://resque.test/in', api_key: 'k' },
          map: { message: 'eml' },
          users: { usertest1: { password: 'testes123' } },
        }),
      },
    })
    try {
      const c = await greeted(port, true)
      if (login) assert.match(await c.send(`AUTH PLAIN ${b64(`\0${login[0]}\0${login[1]}`)}`), /^235 /)
      const reply = await sendMessage(c, 'a@sender.test', 'friend@far.test')
      c.close()
      return reply
    } finally {
      await server.close()
    }
  }

  it('an authenticated message is posted for the user that logged in', async () => {
    assert.match(await send(['usertest1', 'testes123']), /^250 /)
    assert.deepEqual(
      posts.map((p) => [p.url, p.data['resque-user']]),
      [['http://resque.test/in', 'usertest1']],
    )
  })

  it('a message without a login is not posted', async () => {
    await send(null)
    assert.deepEqual(posts, [])
  })
})
