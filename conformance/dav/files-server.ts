import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { directoryServiceRef } from 'haraka-suite/auth'

export const FILES_USER = 'alice@suite.test'
export const FILES_PASSWORD = 'alice-password'

export interface FilesTestServer {
  readonly port: number
  readonly account: string
  /** An app password scoped `files`. */
  readonly appPassword: string
  /** A Bearer session token of the user. */
  token(): Promise<string>
  close(): Promise<void>
}

/**
 * A real server (`createServer`) with the auth, store and DAV services over in-memory files, for client tests of
 * `/dav/files`: one user, plain HTTP, `allow_insecure` so a container reaching it over the Docker bridge may use Basic.
 */
export async function startFilesServer(opts: { host?: string } = {}): Promise<FilesTestServer> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-files-conformance-'))
  const accounts = path.join(tmp, 'accounts.json')
  fs.writeFileSync(accounts, JSON.stringify({ accounts: [{ login: FILES_USER, password: FILES_PASSWORD }] }))
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"files-conformance","type":"module"}')
  const server: Server = await createServer({
    config: {
      services: ['auth', 'store', 'dav'],
      me: 'files.test',
      http: { main: { host: opts.host ?? '127.0.0.1', port: 0 } },
      dav: { main: { allow_insecure: true } },
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096 },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { accounts },
      },
    },
    log: { sinks: [] },
  })
  await server.listen()
  const port = server.http?.port as number
  const directory = server.services.get(directoryServiceRef)
  const principal = await directory.lookup(FILES_USER)
  const admin = directory.admin
  if (!principal || !admin) throw new Error('the bootstrap account is missing')
  const { secret } = await admin.createAppPassword(principal.id, 'rclone', ['files'])
  return {
    port,
    account: principal.account as string,
    appPassword: secret,
    async token() {
      const res = await fetch(`http://127.0.0.1:${port}/auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: FILES_USER, password: FILES_PASSWORD }),
      })
      return ((await res.json()) as { access_token: string }).access_token
    },
    async close() {
      await server.close()
      fs.rmSync(tmp, { recursive: true, force: true })
    },
  }
}
