import { setTimeout as sleep } from 'node:timers/promises'
import { docker, runDetached } from '../../../../../conformance/lib/docker.ts'
import { testImage } from '../../../../../conformance/lib/test-images.ts'

export interface S3Mock {
  readonly endpoint: string
  stop(): Promise<void>
}

/** adobe/s3mock (Apache-2.0) on 127.0.0.1 and a Docker-chosen port; it accepts any credentials and checks no signatures */
export async function startS3Mock(name: string): Promise<S3Mock> {
  const container = await runDetached(name, ['-p', '127.0.0.1::9090', testImage('adobe/s3mock:latest')])
  const port = (await docker(['port', container.name, '9090/tcp'])).trim().split('\n')[0]?.split(':').at(-1)
  const endpoint = `http://127.0.0.1:${port}`
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${endpoint}/`)).status < 500) break
    } catch (err) {
      if (i > 300) {
        const logs = await docker(['logs', container.name]).catch(() => '')
        await container.stop()
        throw new Error(`s3mock did not start: ${(err as Error).message}\n${logs}`)
      }
    }
    await sleep(100)
  }
  return { endpoint, stop: container.stop }
}
