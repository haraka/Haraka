import { type ChildProcess, spawn } from 'node:child_process'
import path from 'node:path'
import { after } from 'node:test'
import { waitFor } from '@haraka/testing'
import { withoutCoverage } from '../../../../../conformance/lib/spawn.ts'
import type { WireBeacon } from '../../src/notify/subscriptions.ts'

const fixture = (name: string) => path.join(import.meta.dirname, 'fixtures', name)

// a test that failed before closing its peers leaves them running, and their IPC channels keep this runner alive
const running = new Set<ChildProcess>()
after(() => {
  for (const child of running) child.kill('SIGKILL')
})

export interface Peer {
  readonly child: ChildProcess
  readonly got: WireBeacon[]
  send(message: unknown): void
}

/** a child process running fixtures/<script> with `config`; it reports each beacon it receives */
export async function startPeer(script: string, config: unknown): Promise<Peer> {
  const child = spawn(process.execPath, [fixture(script), JSON.stringify(config)], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    // the hub is killed -9 in the IPC test
    env: withoutCoverage(process.env),
  })
  running.add(child)
  child.once('exit', () => running.delete(child))
  const got: WireBeacon[] = []
  let ready = false
  child.on('message', (m: { ready?: boolean; got?: WireBeacon }) => {
    if (m.ready) ready = true
    if (m.got) got.push(m.got)
  })
  await waitFor(() => ready, `${script} ready`)
  return { child, got, send: (message) => child.send(message as object) }
}
