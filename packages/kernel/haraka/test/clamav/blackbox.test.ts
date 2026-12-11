import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { closedPort } from '@haraka/testing'
import { EICAR, GTUBE, main, runScenario, startBlackbox } from '../../../../../conformance/mailauth/blackbox.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-outbound-bb-'))
const servers: net.Server[] = []
after(() => {
  for (const s of servers) s.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

const listen = async (server: net.Server) => {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as net.AddressInfo).port
}

/** Stand-ins for the containers: Rspamd (normal + controller) and clamd. */
async function peers(gtube: 'reject' | 'no action' = 'reject') {
  const rspamd = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString()
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/ping') return void res.end('"pong"')
      if (req.url === '/learnspam')
        return void res.end(JSON.stringify({ success: req.headers.password === 'haraka-blackbox' }))
      res.end(JSON.stringify({ action: body.includes(GTUBE) ? gtube : 'no action', score: 1, required_score: 15 }))
    })
  })
  const clamd = net.createServer((s) => {
    let buf = Buffer.alloc(0)
    s.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      if (buf.subarray(-4).equals(Buffer.alloc(4)))
        s.end(buf.includes(Buffer.from(EICAR)) ? 'stream: Eicar-Signature FOUND\0' : 'stream: OK\0')
    })
  })
  return { rspamd: await listen(rspamd), clamd: await listen(clamd) }
}

/** A `docker` that runs nothing and answers `port` and `logs` from the environment. */
const fakeDocker = path.join(dir, 'docker')
fs.writeFileSync(
  fakeDocker,
  [
    '#!/bin/sh',
    '[ -n "$FAKE_FAIL_RUN" ] && [ "$1" = run ] && exit 1',
    'case "$1" in',
    '  port) case "$3" in 11333/tcp) echo "0.0.0.0:$FAKE_RSPAMD";; 11334/tcp) echo "127.0.0.1:$FAKE_RSPAMD";; *) echo "127.0.0.1:$FAKE_CLAMD";; esac;;',
    '  logs) [ -z "$FAKE_SILENT" ] && echo "socket found, clamd started.";;',
    '  *) true;;',
    'esac',
    'exit 0',
    '',
  ].join('\n'),
  { mode: 0o755 },
)

async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  Object.assign(process.env, env)
  try {
    return await fn()
  } finally {
    for (const k of Object.keys(env)) delete process.env[k]
  }
}

describe('the Rspamd + ClamAV black-box runner', () => {
  it('passes against peers that behave like Rspamd and clamd', async () => {
    const p = await peers()
    const env = { FAKE_RSPAMD: String(p.rspamd), FAKE_CLAMD: String(p.clamd) }
    assert.equal(await withEnv(env, () => main(fakeDocker)), 0)
  })

  it('reports what a peer got wrong', async () => {
    const p = await peers('no action')
    const dead = await closedPort()
    const r = await runScenario({
      rspamd: `http://127.0.0.1:${p.rspamd}`,
      controller: `http://127.0.0.1:${dead}`,
      clamd: { host: '127.0.0.1', port: p.clamd },
    })
    assert.equal(r.problems.length, 2)
    assert.match(r.problems.join(' '), /GTUBE not rejected/)
    assert.match(r.problems.join(' '), /learnspam/)
    const none = await runScenario({
      rspamd: `http://127.0.0.1:${dead}`,
      controller: `http://127.0.0.1:${dead}`,
      clamd: { host: '127.0.0.1', port: dead },
    })
    assert.ok(none.problems.length >= 3)
  })

  it('times out waiting, and cleans up when a container does not start', async () => {
    const p = await peers()
    const box = await withEnv({ FAKE_RSPAMD: '1', FAKE_CLAMD: String(p.clamd), FAKE_SILENT: '1' }, () =>
      startBlackbox(fakeDocker),
    )
    await assert.rejects(box.ready(10), /containers not ready/)
    await box.stop()
    await assert.rejects(withEnv({ FAKE_FAIL_RUN: '1' }, () => startBlackbox(fakeDocker)))
  })
})
