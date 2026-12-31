import assert from 'node:assert/strict'
import http from 'node:http'
import type net from 'node:net'
import { after, describe, it } from 'node:test'
import { type AccountId, type ContextSpec, type HookTable, type MessageBody, SERVER_SCOPE } from '#core'
import { type AccountEvent, type StoreHooks, storeServiceRef } from 'haraka-suite/store'
import { createTestKernel, waitFor } from '@haraka/testing'
import { createMemoryDriver } from 'haraka-suite/store'
import { ALICE, boxId, input, message, ORIGIN, service } from '../../../../../conformance/store/kit.ts'
import { createMemoryBlobStore } from 'haraka-suite/store'
import { junkPolicy } from '#mailauth'
import { junkNote } from '#queue'
import { deliver, kit } from '../mailauth/support/kit.ts'
import { rspamdLearn } from 'haraka-suite'
import { learn, rspamdCheck, scan } from '../../src/rspamd/index.ts'

interface Seen {
  readonly path: string
  readonly headers: http.IncomingHttpHeaders
  readonly body: string
}

/** A scripted Rspamd: answers each request with `reply(path)`, records what it got. Port 0, read back. */
async function fakeRspamd(reply: (path: string) => { status?: number; json: unknown }) {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      seen.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString() })
      const r = reply(req.url ?? '')
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(r.json))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  servers.push(server)
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
  return { seen, url }
}
const servers: http.Server[] = []
after(() => {
  for (const s of servers) s.close()
})

const cfg = (url: string, over = {}) => ({
  main: {
    url,
    controller_url: url,
    password: 'pw',
    timeout: 5000,
    max_size: 1 << 20,
    headers: true,
    learn: true,
    ...over,
  },
})
/** The `symbols` of a real `/checkv2` reply: name to `{ name, score, metric_score, description, options }`. */
const SYMBOLS = {
  R_DKIM_ALLOW: {
    name: 'R_DKIM_ALLOW',
    score: -0.2,
    metric_score: -0.2,
    description: 'DKIM verification succeed',
    options: ['example.org:s=selector'],
  },
  BAYES_SPAM: { name: 'BAYES_SPAM', score: 5.1, metric_score: 5.1, description: 'Bayes spam probability is 100%' },
  MIME_GOOD: { name: 'MIME_GOOD', score: -0.1, metric_score: -0.1, options: ['text/plain'] },
}
const MSG = 'From: <a@x.test>\r\nTo: <b@y.test>\r\nSubject: offer\r\n\r\nbuy now\r\n'

describe('rspamd check (/checkv2)', () => {
  it('sends the envelope as headers and the message as the body; reject decides 550', async () => {
    const r = await fakeRspamd(() => ({
      json: {
        action: 'reject',
        score: 20,
        required_score: 15,
        symbols: SYMBOLS,
        milter: {
          add_headers: {
            'X-Spam': 'Yes',
            'X-Rspamd-Score': { value: '20', order: 0 },
            'X-Two': [{ value: 'a' }, { value: 'b' }],
          },
          remove_headers: { 'X-Spam': 1 },
        },
      },
    }))
    const k = kit({}, [{ definition: rspamdCheck, config: cfg(r.url) }])
    const out = await deliver(k, {
      ip: '198.51.100.7',
      helo: 'h.test',
      from: 'a@x.test',
      raw: `X-Spam: forged\r\n${MSG}`,
      rcpts: ['b@y.test', 'c@y.test'],
      user: 'alice',
    })
    assert.equal(out.dataPost.decision?.action, 'reject')
    assert.deepEqual(out.txn.results.get('rspamd')?.symbols, SYMBOLS)
    assert.equal(out.txn.results.get('rspamd')?.score, 20)
    const req = r.seen[0] as Seen
    assert.equal(req.path, '/checkv2')
    assert.deepEqual([req.headers.ip, req.headers.helo, req.headers.from], ['198.51.100.7', 'h.test', 'a@x.test'])
    assert.equal(req.headers['queue-id'], out.txn.id)
    assert.equal(req.headers.rcpt, 'b@y.test, c@y.test')
    assert.equal(req.headers.user, 'alice')
    assert.match(req.body, /Subject: offer/)
    assert.deepEqual(out.body.headers.get('X-Spam'), ['Yes'])
    assert.deepEqual(out.body.headers.get('X-Two'), ['a', 'b'])
    assert.deepEqual(out.body.headers.get('X-Rspamd-Score'), ['20'])
  })

  it('sends a UTF-8 envelope (SMTPUTF8) as UTF-8 header bytes and still scans', async () => {
    const r = await fakeRspamd(() => ({ json: { action: 'reject', score: 20, required_score: 15 } }))
    const k = kit({}, [{ definition: rspamdCheck, config: cfg(r.url) }])
    const out = await deliver(k, {
      ip: '198.51.100.7',
      from: 'jörg@x.test',
      raw: MSG,
      rcpts: ['ж@y.test'],
      user: 'сергей',
    })
    assert.equal(out.dataPost.decision?.action, 'reject')
    const req = r.seen[0] as Seen
    const utf8 = (v: unknown) => Buffer.from(String(v), 'latin1').toString('utf8')
    assert.deepEqual([req.headers.from, req.headers.rcpt, req.headers.user].map(utf8), [
      'jörg@x.test',
      'ж@y.test',
      'сергей',
    ])
  })

  it('add header files the message in Junk through the junk policy', async () => {
    const r = await fakeRspamd(() => ({ json: { action: 'add header', score: 7, required_score: 15 } }))
    const k = kit({}, [
      { definition: rspamdCheck, config: cfg(r.url, { headers: false }) },
      { definition: junkPolicy, config: { main: { rules: ['rspamd.action=add_header'], mailbox: 'Junk' } } },
    ])
    const out = await deliver(k, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG })
    assert.equal(out.dataPost.decision, undefined)
    assert.equal(out.txn.results.get('rspamd')?.action, 'add_header')
    assert.deepEqual(out.txn.notes.get(junkNote)?.reasons, ['rspamd.action=add_header'])
  })

  it('soft reject and greylist tempfail; no action passes; missing fields default', async () => {
    for (const [action, want] of [
      ['soft reject', 'tempfail'],
      ['greylist', 'tempfail'],
      ['no action', undefined],
      [undefined, undefined],
    ] as const) {
      const r = await fakeRspamd(() => ({ json: action ? { action, score: 1, required_score: 15 } : {} }))
      const k = kit({}, [{ definition: rspamdCheck, config: cfg(r.url) }])
      const out = await deliver(k, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG })
      assert.equal(out.dataPost.decision?.action, want, String(action))
    }
  })

  it('writes required_score beside the findings and no is_spam, for the v3 plugins that read them', async () => {
    const r = await fakeRspamd(() => ({ json: { action: 'add header', score: 8, required_score: 15, is_spam: true } }))
    const k = kit({}, [{ definition: rspamdCheck, config: cfg(r.url) }])
    const out = await deliver(k, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG })
    const entry = out.txn.results.get('rspamd')
    assert.equal(entry?.required_score, 15)
    assert.equal(entry?.required, 15)
    assert.equal('is_spam' in (entry ?? {}), false)
  })

  it('stores the reply symbols map as v3 did, and matches it with a rule on a symbol name', async () => {
    const r = await fakeRspamd(() => ({
      json: { action: 'no action', score: 5, required_score: 15, symbols: SYMBOLS },
    }))
    const k = kit({}, [
      {
        definition: rspamdCheck,
        config: cfg(r.url),
        rules: { 'symbols=R_DKIM_ALLOW': 'quarantine 250 2.0.0 dkim aligned' },
      },
    ])
    const out = await deliver(k, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG })
    assert.deepEqual(out.txn.results.get('rspamd')?.symbols, SYMBOLS)
    assert.equal(out.dataPost.decision?.action, 'quarantine')
    assert.equal(out.dataPost.decidedBy?.rule, 'symbols=R_DKIM_ALLOW')
    const ref = out.dataPost.decidedBy?.findings?.find((f) => f.key === 'symbols')
    assert.deepEqual(ref?.value, ['R_DKIM_ALLOW', 'BAYES_SPAM', 'MIME_GOOD'])
    assert.doesNotThrow(() => JSON.stringify(out.dataPost.decidedBy))
  })

  it('a rule on a symbol the reply lacks does not match; no symbols is an empty map', async () => {
    const r = await fakeRspamd(() => ({ json: { action: 'no action', score: 1, required_score: 15 } }))
    const k = kit({}, [
      { definition: rspamdCheck, config: cfg(r.url), rules: { 'symbols=R_DKIM_ALLOW': 'reject 550 5.7.1 no' } },
    ])
    const out = await deliver(k, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG })
    assert.equal(out.dataPost.decision, undefined)
    assert.deepEqual(out.txn.results.get('rspamd')?.symbols, {})
  })

  it('files in Junk on a junk rule naming a symbol', async () => {
    const r = await fakeRspamd(() => ({
      json: { action: 'no action', score: 5, required_score: 15, symbols: SYMBOLS },
    }))
    const k = kit({}, [
      { definition: rspamdCheck, config: cfg(r.url) },
      { definition: junkPolicy, config: { main: { rules: ['rspamd.symbols=BAYES_SPAM'], mailbox: 'Junk' } } },
    ])
    const out = await deliver(k, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG })
    assert.deepEqual(out.txn.notes.get(junkNote)?.reasons, ['rspamd.symbols=BAYES_SPAM'])
  })

  it('bounds the decision record of a reply with hundreds of symbols, and keeps the whole map in the results', async () => {
    const many = Object.fromEntries(
      Array.from({ length: 500 }, (_, i) => [`SYM_${i}`, { name: `SYM_${i}`, score: 1, description: 'd'.repeat(50) }]),
    )
    const r = await fakeRspamd(() => ({ json: { action: 'reject', score: 20, required_score: 15, symbols: many } }))
    const k = kit({}, [{ definition: rspamdCheck, config: cfg(r.url) }])
    const out = await deliver(k, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG })
    assert.equal(Object.keys(out.txn.results.get('rspamd')?.symbols as object).length, 500)
    const ref = out.dataPost.decidedBy?.findings?.find((f) => f.key === 'symbols')
    assert.equal(Array.isArray(ref?.value) && ref.value.length, 64)
    assert.ok(JSON.stringify(out.dataPost.decidedBy).length < 4000)
  })

  it('an unreachable or failing Rspamd gives action=error and lets mail through; large mail is skipped', async () => {
    const broken = await fakeRspamd(() => ({ status: 500, json: {} }))
    for (const url of [broken.url, 'http://127.0.0.1:1']) {
      const k = kit({}, [{ definition: rspamdCheck, config: cfg(url) }])
      const out = await deliver(k, { ip: '198.51.100.7', from: 'a@x.test', raw: MSG })
      assert.equal(out.txn.results.get('rspamd')?.action, 'error')
      assert.deepEqual(out.txn.results.get('rspamd')?.symbols, {})
      assert.equal(out.dataPost.decision, undefined)
      assert.ok(k.lines.some((l) => l.includes('rspamd unavailable')))
    }
    const ok = await fakeRspamd(() => ({ json: { action: 'no action' } }))
    const direct = await scan(
      cfg(ok.url).main,
      { ip: '192.0.2.1', helo: null, from: '', rcpts: [], queueId: 'q', user: null },
      new Blob(['m']).stream(),
    )
    assert.equal(direct.action, 'no action')
    const k = kit({}, [{ definition: rspamdCheck, config: cfg(broken.url, { max_size: 10 }) }])
    const out = await deliver(k, { ip: '198.51.100.7', from: '', raw: MSG })
    assert.equal(out.txn.results.get('rspamd')?.action, 'skipped')
    assert.deepEqual(out.txn.results.get('rspamd')?.symbols, {})
    assert.equal('required_score' in (out.txn.results.get('rspamd') ?? {}), false)
  })
})

const accountContext: ContextSpec<AccountEvent> = {
  view: (event) => ({
    scope: SERVER_SCOPE,
    session: null,
    txn: null,
    server: null,
    results: null,
    logContext: { scope: 'store:0', account: event.account },
    key: event,
    relaying: false,
    event,
  }),
}

describe('rspamd learning from Junk moves (message_moved)', () => {
  it('learns spam into Junk and ham out of it, never from a move to Trash', async () => {
    const r = await fakeRspamd((path) =>
      path === '/learnham' ? { status: 208, json: { error: 'already learned' } } : { json: { success: true } },
    )
    const svc = service({ driver: createMemoryDriver(), blobs: createMemoryBlobStore() })
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    const inbox = await boxId(store, 'INBOX')
    const boxes = await store.mailboxes()
    const junk = boxes.find((b) => b.specialUse.includes('\\Junk')) as (typeof boxes)[number]
    const trash = boxes.find((b) => b.specialUse.includes('\\Trash')) as (typeof boxes)[number]
    await store.append(inbox, [await input(store, message(1, { Subject: 'spammy' }))], ORIGIN)
    const k = createTestKernel<StoreHooks>({
      hooks: { message_moved: { kind: 'observe', context: accountContext } } as unknown as HookTable<StoreHooks>,
      plugins: [{ definition: rspamdLearn, config: cfg(r.url) }],
      services: [{ ref: storeServiceRef as never, impl: svc }],
    })
    const info = (id: string) => boxes.find((b) => b.id === id) as (typeof boxes)[number]
    const event = { account: ALICE as AccountId, origin: ORIGIN, modseq: 1n }
    const move = async (from: string, to: string, uid: number) => {
      const res = await store.copy(from as never, { ranges: [[uid, uid]] } as never, to as never, true, ORIGIN)
      k.kernel.observe('message_moved', event, info(from), info(to), res.mapping)
      return res.mapping[0]?.[1] as number
    }
    const inJunk = await move(inbox, junk.id, 1)
    await waitFor(() => r.seen.length === 1, 'the learnspam request')
    assert.equal(r.seen[0]?.path, '/learnspam')
    assert.equal(r.seen[0]?.headers.password, 'pw')
    assert.match(r.seen[0]?.body ?? '', /Subject: spammy/)
    const back = await move(junk.id, inbox, inJunk)
    await waitFor(() => r.seen.length === 2, 'the learnham request')
    assert.equal(r.seen[1]?.path, '/learnham')
    const again = await move(inbox, junk.id, back)
    await waitFor(() => r.seen.length === 3, 'the second learnspam request')
    await move(junk.id, trash.id, again)
    await new Promise((res) => setTimeout(res, 50))
    assert.equal(r.seen.length, 3)
    await waitFor(() => k.lines.some((l) => l.includes('learned uid')), 'the learned line')
    await store.close()
  })

  it('stays quiet when learning is off and logs a failing controller', async () => {
    const failing = await fakeRspamd(() => ({ status: 500, json: { error: 'no backend' } }))
    await assert.rejects(learn(cfg(failing.url).main, 'spam', new Blob(['x']).stream()), /HTTP 500: no backend/)
    const silent = await fakeRspamd(() => ({ status: 500, json: undefined }))
    await assert.rejects(
      learn({ ...cfg(silent.url).main, password: null }, 'ham', new Blob(['x']).stream()),
      /HTTP 500/,
    )
    const svc = service({ driver: createMemoryDriver(), blobs: createMemoryBlobStore() })
    await svc.ensureAccount(ALICE)
    const store = await svc.open(ALICE)
    const inbox = await boxId(store, 'INBOX')
    const all = await store.mailboxes()
    const junk = all.find((b) => b.specialUse.includes('\\Junk')) as (typeof all)[number]
    await store.append(inbox, [await input(store, message(1))], ORIGIN)
    for (const learnOn of [false, true]) {
      const k = createTestKernel<StoreHooks>({
        hooks: { message_moved: { kind: 'observe', context: accountContext } } as unknown as HookTable<StoreHooks>,
        plugins: [{ definition: rspamdLearn, config: cfg(failing.url, { learn: learnOn }) }],
        services: [{ ref: storeServiceRef as never, impl: svc }],
      })
      const boxes = await store.mailboxes()
      const from = boxes.find((b) => b.id === inbox) as never
      const res = await store.copy(inbox, { ranges: [[1, 1]] } as never, junk.id, false, ORIGIN)
      k.kernel.observe(
        'message_moved',
        { account: ALICE as AccountId, origin: ORIGIN, modseq: 1n },
        from,
        junk,
        res.mapping,
      )
      if (learnOn)
        await waitFor(() => k.lines.some((l) => l.includes('rspamd learn spam failed')), 'the learn spam failure')
      else {
        await new Promise((r) => setTimeout(r, 30))
        assert.equal(k.lines.filter((l) => l.includes('rspamd')).length, 0)
      }
    }
    await store.close()
  })
})

describe('rspamd hardening', () => {
  it('bounds response body size so a runaway Rspamd response cannot OOM the worker', async () => {
    const server = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(`{"action":"no action","pad":"${'x'.repeat(3 * 1024 * 1024)}"}`)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    servers.push(server)
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
    const k = kit({}, [{ definition: rspamdCheck, config: cfg(url) }])
    const out = await deliver(k, {
      ip: '198.51.100.7',
      helo: 'h.test',
      from: 'a@x.test',
      raw: MSG,
      rcpts: ['b@y.test'],
    })
    assert.equal(out.dataPost.findings.of('rspamd')?.action, 'error')
  })

  it('refuses HTTP redirects from Rspamd endpoints', async () => {
    let secretHit = false
    const secret = http.createServer((req, res) => {
      secretHit = true
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ action: 'no action', score: 0 }))
      })
    })
    await new Promise<void>((resolve) => secret.listen(0, '127.0.0.1', () => resolve()))
    servers.push(secret)
    const secretUrl = `http://127.0.0.1:${(secret.address() as net.AddressInfo).port}/secret`
    const server = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(307, { location: secretUrl })
        res.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    servers.push(server)
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
    await assert.rejects(
      scan(
        cfg(url).main,
        { ip: '198.51.100.7', helo: 'h.test', from: 'a@x.test', rcpts: ['b@y.test'], queueId: 'q1', user: null },
        new Blob([MSG]).stream(),
      ),
    )
    assert.equal(secretHit, false, 'redirect target must never be requested')
  })

  it('ignores malformed header names/values returned by Rspamd instead of crashing or injecting headers', async () => {
    const r = await fakeRspamd(() => ({
      json: {
        action: 'add header',
        score: 6,
        required_score: 5,
        milter: {
          add_headers: {
            'Bad Header': 'nope',
            'X-Injected': 'ok\r\nBcc: attacker@evil.test',
            'X-Safe': 'clean',
          },
        },
      },
    }))
    const k = kit({}, [{ definition: rspamdCheck, config: cfg(r.url) }])
    const out = await deliver(k, {
      ip: '198.51.100.7',
      helo: 'h.test',
      from: 'a@x.test',
      raw: MSG,
      rcpts: ['b@y.test'],
    })
    assert.equal(out.dataPost.findings.of('rspamd')?.action, 'add_header')
    assert.deepEqual(out.body.headers.get('X-Safe'), ['clean'])
    assert.deepEqual(out.body.headers.get('X-Injected'), [])
    assert.deepEqual(out.body.headers.get('Bcc'), [])
  })
})

export type { MessageBody }
