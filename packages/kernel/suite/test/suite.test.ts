import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { after, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger, definePluginFor } from 'haraka/core'
import { directoryServiceRef } from 'haraka/sasl'
import { storeServiceRef } from '#store'
import { waitFor } from '@haraka/testing'
import { memoryDirectory } from './deliver/support/directory.ts'
import { mcpCommand, suiteCommands } from '../src/commands.ts'
import { createServer, type SuiteHooks, suite } from '../src/index.ts'

const ORIGIN = { protocol: 'imap', session: null } as const
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-suite-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

function io() {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: {
      out: (t: string) => void out.push(t),
      err: (t: string) => void err.push(t),
      fetch: async () => new Response('', { status: 401 }),
    },
  }
}

describe('the suite extension', () => {
  it('starts no shared store for a supervisor without the store service', async () => {
    const log = createLogger({ sinks: [], level: 'emerg' }, { scope: 'boot' })
    const loader = createConfigLoader({ kind: 'objects', objects: {}, env: false }, log)
    assert.equal(await suite.beforeWorkers?.({ loader, root: tmp, services: ['smtp'], log }), null)
    await loader.close()
  })

  it('fires store events at plugins hooking them; deliver without a queue store reports it', async () => {
    const seen: string[] = []
    const watcher = definePluginFor<SuiteHooks>()({
      name: 'watch_store',
      hooks: { mailbox_changed: (_ctx, mailbox, change) => void seen.push(`${mailbox.name} ${change}`) },
    })
    const server = await createServer({
      config: {
        services: ['store', 'deliver'],
        plugins: 'watch_store',
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        imap: { namespace: { other: 'Users/', shared: 'Public/' } },
        http: { main: { enabled: false } },
      },
      plugins: [watcher],
      services: [
        {
          ref: directoryServiceRef,
          impl: memoryDirectory({ principals: [{ name: 'alice', emails: ['alice@t.test'] }] }),
        },
      ],
      log: { sinks: [{ format: 'json', write: () => undefined }] },
    })
    try {
      const stores = server.services.get(storeServiceRef)
      await stores.ensureAccount('alice' as AccountId)
      const store = await stores.open('alice' as AccountId)
      await store.createMailbox('Projects', {}, ORIGIN)
      await store.close()
      await waitFor(() => seen.includes('Projects created'), 'the mailbox_changed hook')
      assert.ok(server.health().checks.some((c) => c.name === 'deliver' && c.detail === 'no queue store'))
    } finally {
      await server.close()
    }
  })
})

describe("the suite's commands", () => {
  const dir = path.join(tmp, 'cfg')
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'config', 'http.ini'),
    '[main]\nenabled=true\nhost=::1\nport=8999\n[admin]\ntoken=t\n',
  )

  it('store: only verify, and it prints each problem the server reports', async () => {
    const a = io()
    assert.equal(await suiteCommands.store?.(['nope'], a.io), 2)
    assert.match(a.err.join(''), /usage: haraka store verify/)
    const report = {
      accounts: 2,
      mail: [{ code: 'UID', detail: 'gap' }],
      index: { problems: [{ account: 'a', kind: 'share', object: '', detail: 'stale' }], repaired: true },
      orphans: [],
    }
    const b = { ...io(), out: [] as string[] }
    const code = await suiteCommands.store?.(['verify', '--repair', 'a', '-c', dir], {
      out: (t) => void b.out.push(t),
      err: (t) => void b.out.push(t),
      fetch: async () => Response.json(report),
    })
    assert.equal(code, 1)
    assert.equal(b.out.join(''), 'mail UID: gap\nindex a share -: stale (repaired)\n2 accounts: 1 problems\n')
  })

  it('store retention starts a run, follows it to its end and prints each mailbox and error; store export prints where it writes', async () => {
    const bodies: unknown[] = []
    const urls: string[] = []
    const run = async (args: string[], ...answers: unknown[]) => {
      const out: string[] = []
      const code = await suiteCommands.store?.([...args, '-c', dir], {
        out: (t) => void out.push(t),
        err: (t) => void out.push(t),
        fetch: async (url, init) => {
          urls.push(`${init?.method} ${new URL(String(url)).pathname}`)
          if (init?.body) bodies.push(JSON.parse(String(init.body)))
          return Response.json(answers.shift())
        },
      })
      return { code, out: out.join('') }
    }
    const report = {
      status: 'done',
      accounts: 3,
      messages: 4,
      bytes: 900,
      archived: 4,
      held: 1,
      tombstones: 7,
      items: [{ account: 'a', mailbox: 'Trash', messages: 4 }],
      errors: ['b: disk full'],
    }
    const running = { id: 'r1', status: 'running' }
    assert.deepEqual(await run(['retention'], running, running, report), {
      code: 1,
      out: 'a Trash: 4\nerror b: disk full\ndeleted 4 messages (900 bytes) in 3 accounts; 4 archived, 1 accounts held, 7 tombstones trimmed\n',
    })
    assert.deepEqual(urls, [
      'POST /api/v1/retention/runs',
      'GET /api/v1/retention/runs/r1',
      'GET /api/v1/retention/runs/r1',
    ])
    assert.deepEqual(
      await run(['retention', '--dry-run'], running, { id: 'r1', status: 'failed', error: 'archive away' }),
      { code: 1, out: 'retention run r1 failed: archive away\n' },
    )
    assert.deepEqual(await run(['export', 'a@t.test'], { id: 'x1', location: '/arch/exports/x1/' }), {
      code: 0,
      out: 'export x1 started: /arch/exports/x1/ (GET /api/v1/retention/exports/x1)\n',
    })
    assert.deepEqual(bodies, [{ dryRun: false }, { dryRun: true }, { principal: 'a@t.test' }])
  })

  it('mcp: a failed operator sign-in ends the command; without credentials it runs on the given streams', async () => {
    const saved = { user: process.env.HARAKA_USER, password: process.env.HARAKA_PASSWORD }
    process.env.HARAKA_USER = 'ops@t.test'
    process.env.HARAKA_PASSWORD = 'wrong'
    try {
      const a = io()
      assert.equal(await suiteCommands.mcp?.(['-c', dir], a.io), 1)
      assert.equal(a.err.join(''), '[admin] sign-in as ops@t.test failed: 401\n')
    } finally {
      for (const [k, v] of [
        ['HARAKA_USER', saved.user],
        ['HARAKA_PASSWORD', saved.password],
      ] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
    const bare = path.join(tmp, 'bare')
    fs.mkdirSync(bare)
    fs.writeFileSync(path.join(bare, 'http.ini'), '[main]\nhost=0.0.0.0\n')
    const b = io()
    const code = await mcpCommand(['-c', bare], {
      ...b.io,
      input: Readable.from([]),
      output: { write: () => true },
      env: { HARAKA_URL: 'http://127.0.0.1:1' },
    })
    assert.equal(code, 0)
  })
})
