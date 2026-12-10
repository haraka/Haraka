import net from 'node:net'
import { docker } from '../lib/docker.ts'

/** A port nothing listens on right now, chosen by the OS (tests never bind fixed ports). */
export async function unusedPort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** The host port Docker chose for `containerPort` (published as `127.0.0.1::<containerPort>`). */
export async function publishedPort(name: string, containerPort: number, bin = 'docker'): Promise<number> {
  const out = await docker(['port', name, `${containerPort}/tcp`], bin)
  const port = Number(out.trim().split('\n')[0]?.split(':').at(-1))
  if (!Number.isInteger(port) || port <= 0) throw new Error(`${name}: no host port for ${containerPort}/tcp`)
  return port
}

export async function waitForTcp(port: number, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.connect(port, '127.0.0.1')
      s.once('connect', () => {
        s.destroy()
        resolve(true)
      })
      s.once('error', () => resolve(false))
    })
    if (ok) return
    if (Date.now() > deadline) throw new Error(`port ${port} never opened`)
    await new Promise((r) => setTimeout(r, 250))
  }
}
