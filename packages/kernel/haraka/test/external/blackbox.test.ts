import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { GTUBE, main, runScenario, startRspamdMilter } from '../../../../../conformance/external/milter-blackbox.ts'
import { Command, Response } from '../../src/external/milter/protocol.ts'
import { fakeMilter, indexed, reply } from './support/milter.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-milter-bb-'))
const cleanup: (() => Promise<void>)[] = []
after(async () => {
  for (const c of cleanup.reverse()) await c()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Behaves like Rspamd's milter: rejects GTUBE, otherwise adds its two headers. */
async function rspamdLike(headers = true, refuse?: string) {
  const m = await fakeMilter({
    script: (cmd, seen) => {
      if (cmd.code === refuse) return [reply(Response.reject)]
      if (cmd.code !== Command.bodyEnd) return undefined
      const body = seen
        .filter((c) => c.code === Command.body)
        .map((c) => c.data.toString())
        .join('')
      if (body.includes(GTUBE)) return [reply(Response.replyCode, '554 5.7.1 Gtube pattern')]
      return headers
        ? [
            reply(Response.addHeader, 'X-Spamd-Bar', '/'),
            indexed(Response.insertHeader, 1, 'Authentication-Results', 'mx; none'),
            reply(Response.continue),
          ]
        : [reply(Response.continue)]
    },
  })
  cleanup.push(m.close)
  return m
}

/** A `docker` that runs nothing and answers `port` from the environment. */
const fakeDocker = path.join(dir, 'docker')
fs.writeFileSync(
  fakeDocker,
  [
    '#!/bin/sh',
    '[ -n "$FAKE_FAIL_RUN" ] && [ "$1" = run ] && exit 1',
    '[ -n "$FAKE_FAIL_PORT" ] && [ "$1" = port ] && exit 1',
    '[ "$1" = port ] && echo "127.0.0.1:$FAKE_MILTER"',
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

describe('the Rspamd milter black-box runner', () => {
  it('passes against a peer that behaves like Rspamd', async () => {
    const m = await rspamdLike()
    assert.equal(await withEnv({ FAKE_MILTER: String(m.port) }, () => main(fakeDocker)), 0)
  })

  it('reports what a peer got wrong', async () => {
    const m = await rspamdLike(false)
    assert.equal(await withEnv({ FAKE_MILTER: String(m.port) }, () => main(fakeDocker)), 1)
    const r = await runScenario(m.socket)
    assert.match(r.problems.join(' '), /no X-Spamd-Bar/)
    assert.match(r.problems.join(' '), /no Authentication-Results/)
    const picky = await rspamdLike(true, Command.data)
    assert.match((await runScenario(picky.socket)).problems.join(' '), /clean message: 550/)
    const dead = await runScenario('inet:127.0.0.1:1')
    assert.match(dead.problems.join(' '), /clean message: 4\d\d/)
    assert.match(dead.problems.join(' '), /GTUBE not rejected/)
  })

  it('times out waiting, and cleans up when the container does not start', async () => {
    const box = await withEnv({ FAKE_MILTER: '1' }, () => startRspamdMilter(fakeDocker))
    await assert.rejects(box.ready(10), /not ready/)
    await box.stop()
    await assert.rejects(withEnv({ FAKE_FAIL_RUN: '1' }, () => startRspamdMilter(fakeDocker)))
    await assert.rejects(withEnv({ FAKE_FAIL_PORT: '1' }, () => startRspamdMilter(fakeDocker)))
  })
})
