import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { checkScenario, main, startPostfix } from '../../../../../conformance/outbound/postfix.ts'
import { runScenario } from '../../../../../conformance/outbound/scenario.ts'
import { type Sink, startSink, testCerts } from '../../../../../conformance/outbound/sink.ts'

const sinks: Sink[] = []
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-outbound-fake-docker-'))
after(async () => {
  await Promise.all(sinks.map((s) => s.close()))
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Stands in for `docker`: `logs` says Postfix started unless FAKE_POSTFIX_SILENT is set. */
const fakeDocker = path.join(dir, 'docker')
fs.writeFileSync(
  fakeDocker,
  '#!/bin/sh\ncase "$1" in\n  logs) [ -z "$FAKE_POSTFIX_SILENT" ] && echo "postfix/master[1]: daemon started";;\n  *) true;;\nesac\nexit 0\n',
  { mode: 0o755 },
)

async function sink() {
  const s = await startSink({
    me: 'mx.example.test',
    tls: { key: testCerts.key, cert: testCerts.cert },
    onRcpt: (to) =>
      to.startsWith('nosuchuser') ? { code: 550, enhanced: '5.1.1', lines: ['unknown user'] } : undefined,
  })
  sinks.push(s)
  return s
}

const mailbox = (s: Sink, user: string) =>
  s.messages
    .filter((m) => m.to.includes(`${user}@example.test`))
    .map((m) => m.body.toString().replaceAll('\r\n', '\n'))
    .join('\n')

describe('the black-box outbound scenario', () => {
  it('passes against the v4 sink, mailboxes included', async () => {
    const s = await sink()
    const r = await runScenario(s.port)
    assert.deepEqual(checkScenario(r, { bob: mailbox(s, 'bob'), carol: mailbox(s, 'carol') }), [])
    assert.deepEqual(checkScenario(r, null), [])
  })

  it('names every missing outcome', () => {
    const problems = checkScenario(
      { events: [], reports: [{ secured: false, tls: null } as never], reused: 0, lines: [] },
      { bob: '', carol: '' },
    )
    assert.equal(problems.length, 9)
  })

  it('runs the Postfix container through docker and reports problems', async () => {
    const s = await sink()
    assert.equal(await main(['--port', String(s.port)], fakeDocker), 1)
    const postfix = await startPostfix(s.port, fakeDocker)
    assert.equal(await postfix.mailbox('bob'), '')
    process.env.FAKE_POSTFIX_SILENT = '1'
    try {
      await assert.rejects(postfix.ready(10), /postfix did not start/)
    } finally {
      delete process.env.FAKE_POSTFIX_SILENT
      await postfix.container.stop()
    }
  })
})
