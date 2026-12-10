import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLogger, type Logger, textSink } from '@haraka/core'
import { waitFor } from '@haraka/testing'
import type { HttpMount } from 'haraka'
import { type FakeAcme, type FakeAcmeOptions, startFakeAcme } from '../../../../../conformance/admin/acme/server.ts'
import { type RunningHttp, startHttp } from '../../../../kernel/haraka/src/http.ts'

export interface AcmeEnv {
  readonly dir: string
  readonly acme: FakeAcme
  readonly http: RunningHttp
  readonly log: Logger
  readonly lines: string[]
  /** What the responder listener serves; tests put the client's responder here. */
  readonly mounts: HttpMount[]
  close(): Promise<void>
}

/** A temp dir, a real HTTP listener for the HTTP-01 responder, and the fake ACME server validating against it. */
export async function acmeEnv(options: Partial<FakeAcmeOptions> = {}): Promise<AcmeEnv> {
  const dir = mkdtempSync(path.join(tmpdir(), 'acme-test-'))
  const lines: string[] = []
  const log = createLogger({ sinks: [textSink((l) => lines.push(l))], level: 'debug' }, { scope: 'admin' })
  const mounts: HttpMount[] = []
  try {
    const http = await startHttp({ host: '127.0.0.1', port: 0, mounts: () => mounts, authorize: async () => null, log })
    const acme = await startFakeAcme({ resolve: () => ({ host: '127.0.0.1', port: http.port }), ...options })
    return {
      dir,
      acme,
      http,
      log,
      lines,
      mounts,
      async close() {
        await Promise.all([acme.close(), http.close()])
        rmSync(dir, { recursive: true, force: true })
      },
    }
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    throw err
  }
}

/** Waits until the manager's order leaves pending/ready. */
export function settled<T extends { status: string }>(get: () => T | null): Promise<T> {
  return waitFor(() => {
    const o = get()
    return o !== null && o.status !== 'pending' && o.status !== 'ready' && o
  }, 'the order to leave pending/ready')
}
