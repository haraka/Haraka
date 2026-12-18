import fs from 'node:fs'
import path from 'node:path'
import tls from 'node:tls'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger, HarakaError } from '#core'
import { readAdminToken } from './admin-token.ts'
import { httpEnabled, httpSchema, readMe, tlsSchema } from './config.ts'

/** How local tools reach the running server's admin API. */
export interface AdminClient {
  /** `http(s)://<host>:<port>` of the http.ini listener. */
  readonly url: string
  readonly token: string | null
  /** http.ini `[main] enabled`, as the daemon reads it. */
  readonly enabled: boolean
  /** `fetch` for `url`: over https it trusts the system roots and the install's certificate, for `config/me`. */
  readonly fetch: typeof fetch
  close(): Promise<void>
}

/** The operator token local tools send: http.ini `[admin] token`, else the install's `data/admin.token` file. */
export function adminTokenOf(dir: string, configured: string | null | undefined): string | null {
  return configured || readAdminToken(path.basename(dir) === 'config' ? path.dirname(dir) : dir)
}

/** A wildcard listen address is reached on the loopback of its family. */
const localHost = (host: string) => (host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host)

/**
 * `fetch` that turns a refused connection into one line: http.ini's `enabled` reloads in a running server, but the
 * listener starts only with the server.
 */
const listening =
  (url: string, f: typeof fetch): typeof fetch =>
  (input, init) =>
    f(input, init).catch((err: Error) => {
      if ((err.cause as { code?: unknown } | undefined)?.code !== 'ECONNREFUSED') throw err
      throw new HarakaError(
        'ADMIN_UNREACHABLE',
        `the admin API is not listening on ${url}: is http.ini [main] enabled=true, and Haraka restarted since?`,
        { cause: err, temporary: true },
      )
    })

/** The admin API client of the install in config dir `dir`; `base` is the fetch it wraps. */
export async function adminClient(dir: string, base: typeof fetch): Promise<AdminClient> {
  const loader = createConfigLoader(
    { kind: 'directory', dir, watch: false },
    createLogger({ sinks: [], level: 'emerg' }, { scope: 'config' }),
  )
  const http = (await loader.load('http.ini', httpSchema)).current().value
  const certs = (await loader.load('tls.ini', tlsSchema)).current().value.main
  const enabled = await httpEnabled(loader, http.main.enabled)
  const me = await readMe(loader)
  await loader.close()
  const host = localHost(http.main.host)
  const authority = `${host.includes(':') ? `[${host}]` : host}:${http.main.port}`
  const token = adminTokenOf(dir, http.admin.token)
  const certFile = path.resolve(dir, certs.cert)
  // the daemon serves https only with both PEMs (create-server.ts); otherwise it listens in plain http
  if (!http.main.tls || !fs.existsSync(certFile) || !fs.existsSync(path.resolve(dir, certs.key))) {
    const url = `http://${authority}`
    return { url, token, enabled, fetch: listening(url, base), close: async () => undefined }
  }
  // The listener is local (127.0.0.1, ::1) but its certificate names config/me: verify for that name. The install's
  // own certificate is trusted as well, as quickstart's is self-signed; an ACME one chains to the system roots.
  // imported here: every worker loads the CLI's modules, and undici would add ~6 MB to each
  const { Agent } = await import('undici')
  const agent = new Agent({
    connect: { ca: [...tls.getCACertificates('default'), fs.readFileSync(certFile, 'utf8')], servername: me },
  })
  const url = `https://${authority}`
  return {
    url,
    token,
    enabled,
    // the cast: `dispatcher` is Node's extension of RequestInit, unknown to the DOM lib the UI e2e typechecks use
    fetch: listening(url, (input, init) => base(input, { ...init, dispatcher: agent } as RequestInit)),
    close: () => agent.close(),
  }
}
