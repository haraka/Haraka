import net from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { unusedPort } from '../auth/ports.ts'
import { type Container, docker, runDetached } from './docker.ts'
import { testImage } from './test-images.ts'

export interface Valkey {
  readonly port: number
  readonly password: string
  restart(): Promise<void>
  stop(): Promise<void>
}

/**
 * Whether valkey answers PING on the host port. Docker can answer inside the container before it forwards that port
 * (OrbStack), so the check goes over the port the tests use.
 */
function pong(port: number, password: string): Promise<boolean> {
  return new Promise((resolve) => {
    let got = ''
    const s = net.connect(port, '127.0.0.1', () => s.write(`AUTH ${password}\r\nPING\r\n`))
    s.on('data', (d) => {
      got += d.toString()
      if (got.includes('+PONG')) s.destroy()
    })
    s.on('error', () => {})
    s.on('close', () => resolve(got.includes('+PONG')))
  })
}

/** valkey/valkey (BSD-3-Clause) on 127.0.0.1; a fixed host port so `docker restart` keeps it */
export async function startValkey(base: string): Promise<Valkey> {
  const password = 'haraka-test'
  let port = 0
  let container: Container | undefined
  // another run can take the free port before Docker binds it
  for (let attempt = 1; !container; attempt++) {
    port = await unusedPort()
    const args = [
      '-p',
      `127.0.0.1:${port}:6379`,
      testImage('valkey/valkey:latest'),
      'valkey-server',
      '--requirepass',
      password,
    ]
    container = await runDetached(base, [...args, '--save', '', '--appendonly', 'no']).catch((err: Error) => {
      if (attempt >= 5 || !/port is already allocated|address already in use/i.test(err.message)) throw err
      return undefined
    })
  }
  const { name } = container
  const ready = async () => {
    for (let i = 0; i < 300; i++) {
      if (await pong(port, password)) return
      await sleep(100)
    }
    throw new Error('valkey did not start')
  }
  await ready()
  return {
    port,
    password,
    async restart() {
      await docker(['restart', name])
      await ready()
    },
    stop: container.stop,
  }
}

/** One container per test file, started by the first `get()`. */
export function lazyValkey(base: string): { get(): Promise<Valkey>; stop(): Promise<void> } {
  let started: Promise<Valkey> | undefined
  return {
    get: () => {
      started ??= startValkey(base)
      return started
    },
    stop: async () => (started ? (await started).stop() : undefined),
  }
}
