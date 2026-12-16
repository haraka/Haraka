import { runDetached } from '../lib/docker.ts'
import { publishedPort, waitForTcp } from './ports.ts'
import { testImage } from '../lib/test-images.ts'

export interface PostgresContainer {
  readonly url: string
  stop(): Promise<void>
}

/**
 * A throwaway `postgres:17` on a Docker-chosen 127.0.0.1 port, data on tmpfs. Ready when a query succeeds
 * (`isReady`), since the image's init phase restarts the server once.
 */
export async function startPostgres(
  isReady: (url: string) => Promise<boolean>,
  image = testImage('postgres:17'),
  bin = 'docker',
): Promise<PostgresContainer> {
  const c = await runDetached(
    'haraka-v4-s-auth-pg',
    ['-e', 'POSTGRES_PASSWORD=haraka', '-p', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql/data', image],
    bin,
  )
  try {
    const port = await publishedPort(c.name, 5432, bin)
    const url = `postgres://postgres:haraka@127.0.0.1:${port}/postgres`
    await waitForTcp(port)
    const deadline = Date.now() + 60_000
    while (!(await isReady(url))) {
      if (Date.now() > deadline) throw new Error(`${c.name} never became ready`)
      await new Promise((r) => setTimeout(r, 250))
    }
    return { url, stop: () => c.stop() }
  } catch (err) {
    await c.stop()
    throw err
  }
}
