import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { after, it } from 'node:test'
import type { DeliveryEvent } from '@haraka/core'
import { waitFor } from '@haraka/testing'
import { spawnServer } from '../../../conformance/lib/spawn.ts'
import { tempDir } from './support/index.ts'

const CHILD = path.join(import.meta.dirname, 'fixtures', 'exporter-child.ts')
const COUNT = 95

/** The webhook receiver: answers the first `answered` batches, then holds every later one open (the child is killed). */
async function receiver() {
  const events: DeliveryEvent[] = []
  let answered = Number.POSITIVE_INFINITY
  let held = 0
  const open = new Set<http.ServerResponse>()
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => {
      body += c.toString()
    })
    req.on('end', () => {
      for (const line of body.split('\n')) if (line) events.push(JSON.parse(line) as DeliveryEvent)
      if (answered-- > 0) res.end()
      else {
        held++
        open.add(res)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    events,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    hold(after: number) {
      answered = after
    },
    get held() {
      return held
    },
    close() {
      for (const res of open) res.destroy()
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

const cleanups: (() => Promise<void>)[] = []
after(async () => {
  for (const c of cleanups.reverse()) await c()
})

it('a process killed while shipping resumes after a restart: every event arrives, repeats keep their ids', async () => {
  const t = await tempDir()
  cleanups.push(t.remove)
  const r = await receiver()
  cleanups.push(r.close)
  r.hold(3)
  const dir = path.join(t.dir, '0')
  const first = await spawnServer({ command: process.execPath, args: [CHILD, dir, r.url, String(COUNT)] })
  cleanups.push(async () => void first.child.kill('SIGKILL'))
  await waitFor(() => r.held === 1, 'a batch in flight when the process dies')
  first.child.kill('SIGKILL')
  await new Promise((resolve) => first.child.once('exit', resolve))
  const before = new Set(r.events.map((e) => e.recipient))
  assert.ok(before.size < COUNT, 'the kill came before everything was shipped')

  r.hold(Number.POSITIVE_INFINITY)
  const second = await spawnServer({ command: process.execPath, args: [CHILD, dir, r.url, '0'] })
  cleanups.push(async () => void second.child.kill('SIGKILL'))
  await waitFor(() => new Set(r.events.map((e) => e.recipient)).size === COUNT, 'every event after the restart')
  second.child.disconnect()
  await new Promise((resolve) => second.child.once('exit', resolve))

  const byId = new Map<string, Set<string>>()
  for (const e of r.events) byId.set(e.id, (byId.get(e.id) ?? new Set()).add(e.recipient))
  assert.equal(byId.size, COUNT, 'one id per event')
  for (const recipients of byId.values()) assert.equal(recipients.size, 1, 'a repeated id is the same event')
  assert.ok(r.events.length > COUNT, 'the batch in flight at the kill was sent again')
})
