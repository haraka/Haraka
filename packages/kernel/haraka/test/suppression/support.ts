import fs from 'node:fs'
import path from 'node:path'
import { clockServiceRef, type LogRecord, type SuppressionList, suppressionListRef } from '#core'
import { createServer, type Server, type ServiceProvision } from 'haraka'

export const fixture = (name: string) =>
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'arf', name), 'utf8')

export interface Booted {
  server: Server
  list: SuppressionList
  http: string
  records: LogRecord[]
  clock: { t: number }
}

/** A library-mode server with the suppression service and the fbl plugin; its SQLite file in `dir`. */
export async function boot(
  dir: string,
  suppression: Record<string, unknown> = {},
  config: Record<string, unknown> = {},
  services: readonly ServiceProvision[] = [],
): Promise<Booted> {
  const records: LogRecord[] = []
  const clock = { t: 1_000_000 }
  const server = await createServer({
    config: {
      me: 'mail.sender.example',
      services: ['smtp', 'suppression'],
      plugins: ['fbl'],
      smtp: { 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' }, main: { host_list: 'sender.example' } },
      http: { main: { port: 0 } },
      suppression: {
        sqlite: { path: path.join(dir, `${Math.random()}.sqlite`) },
        fbl: { addresses: 'FBL@sender.example' },
        ...suppression,
      },
      ...config,
    },
    log: { sinks: [{ format: 'json', write: (r) => void records.push(r) }], level: 'debug' },
    services: [{ ref: clockServiceRef, impl: { now: () => clock.t, monotonic: () => performance.now() } }, ...services],
  })
  await server.listen()
  return {
    server,
    list: server.services.find(suppressionListRef) as SuppressionList,
    http: `http://127.0.0.1:${server.http?.port}`,
    records,
    clock,
  }
}
