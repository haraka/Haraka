import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { X509Certificate } from 'node:crypto'
import tls from 'node:tls'
import { createLogger, textSink } from '../../../packages/kernel/haraka/src/core/index.ts'
import { startHttp } from '../../../packages/kernel/haraka/src/http.ts'
import { createAcmeManager } from '../../../packages/kernel/suite/src/onboard/acme/index.ts'
import { docker, runDetached } from '../../lib/docker.ts'

/**
 * Black-box run against Let's Encrypt's Pebble (MPL-2.0: container only, its source is not read). The container's VA
 * validates HTTP-01 against this process's responder through `host.docker.internal`, so the identifier is that name.
 * `node conformance/admin/acme/pebble.ts`; needs Docker; not part of `npm test`.
 */

export const PEBBLE_IMAGE =
  process.env.PEBBLE_IMAGE ??
  'ghcr.io/letsencrypt/pebble@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef'
/** In the s-admin-acme dev range (31800-31899). */
export const RESPONDER_PORT = Number(process.env.PEBBLE_RESPONDER_PORT ?? 31880)
const CONTAINER_CONFIG = '/haraka/pebble-config.json'
/** Where the image keeps the CA that signs Pebble's own HTTPS listener (Pebble README). */
const MINICA = '/test/certs/pebble.minica.pem'

/** Pebble's config file (README): the VA's HTTP-01 port is the responder's. */
export function pebbleConfig(httpPort: number): object {
  return {
    pebble: {
      listenAddress: '0.0.0.0:14000',
      managementListenAddress: '0.0.0.0:15000',
      certificate: 'test/certs/localhost/cert.pem',
      privateKey: 'test/certs/localhost/key.pem',
      httpPort,
      tlsPort: 5001,
      ocspResponderURL: '',
      externalAccountBindingRequired: false,
    },
  }
}

/** `docker run` arguments after the name; ports published on 127.0.0.1 only. */
export function pebbleRunArgs(configDir: string, env: Readonly<Record<string, string>> = {}): string[] {
  return [
    '-p',
    '127.0.0.1::14000',
    '--add-host',
    'host.docker.internal:host-gateway',
    '-v',
    `${configDir}:/haraka:ro`,
    ...Object.entries({ PEBBLE_VA_NOSLEEP: '1', ...env }).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    PEBBLE_IMAGE,
    '-config',
    CONTAINER_CONFIG,
  ]
}

/** `docker port <name> 14000` → the host port (`127.0.0.1:55001`). */
export function parsePublishedPort(output: string): number {
  const m = /:(\d+)\s*$/m.exec(output.trim())
  if (m === null) throw new Error(`pebble: no published port in ${JSON.stringify(output)}`)
  return Number(m[1])
}

export interface PebbleResult {
  readonly image: string
  readonly names: readonly string[]
  readonly status: string
  readonly error?: string
  readonly chain: readonly { subject: string; issuer: string; notAfter: string; san?: string }[]
  readonly elapsedMs: number
}

export function describeChain(pem: string): PebbleResult['chain'] {
  return (pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []).map((block) => {
    const c = new X509Certificate(block)
    return {
      subject: c.subject.replace(/\n/g, ', '),
      issuer: c.issuer.replace(/\n/g, ', '),
      notAfter: new Date(c.validTo).toISOString(),
      ...(c.subjectAltName ? { san: c.subjectAltName } : {}),
    }
  })
}

export function summarize(r: PebbleResult): string {
  const lines = [`pebble ${r.image}: ${r.names.join(',')} -> ${r.status} in ${r.elapsedMs} ms`]
  if (r.error) lines.push(`  error: ${r.error}`)
  for (const [i, c] of r.chain.entries())
    lines.push(`  [${i}] ${c.subject} <- ${c.issuer} until ${c.notAfter}${c.san ? ` (${c.san})` : ''}`)
  return lines.join('\n')
}

// Needs Docker and a pulled image; run by hand.
/* node:coverage disable */
async function until(probe: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await probe().catch(() => false))) {
    if (Date.now() > deadline) throw new Error('pebble: did not come up')
    await new Promise((r) => setTimeout(r, 250))
  }
}

export async function runPebble(names = ['host.docker.internal']): Promise<PebbleResult> {
  const work = await mkdtemp(path.join(tmpdir(), 's-admin-acme-pebble-'))
  const lines: string[] = []
  const log = createLogger({ sinks: [textSink((l) => lines.push(l))], level: 'debug' }, { scope: 'admin' })
  const started = Date.now()
  let container: Awaited<ReturnType<typeof runDetached>> | undefined
  let http: Awaited<ReturnType<typeof startHttp>> | undefined
  try {
    await writeFile(path.join(work, 'pebble-config.json'), JSON.stringify(pebbleConfig(RESPONDER_PORT)))
    container = await runDetached('s-admin-acme-pebble', pebbleRunArgs(work))
    const port = parsePublishedPort(await docker(['port', container.name, '14000']))
    await docker(['cp', `${container.name}:${MINICA}`, path.join(work, 'minica.pem')])
    tls.setDefaultCACertificates([
      ...tls.getCACertificates('default'),
      await readFile(path.join(work, 'minica.pem'), 'utf8'),
    ])
    const directoryUrl = `https://localhost:${port}/dir`
    await until(async () => (await fetch(directoryUrl)).ok, 30_000)
    const manager = createAcmeManager({ directoryUrl, dir: path.join(work, 'acme'), log, pollIntervalMs: 500 })
    http = await startHttp({
      host: '127.0.0.1',
      port: RESPONDER_PORT,
      mounts: () => [manager.responder],
      authorize: async () => null,
      log,
    })
    await manager.start()
    const [order] = await manager.order(names)
    let o = manager.getOrder(order.id)
    while (o && (o.status === 'pending' || o.status === 'ready')) {
      await new Promise((r) => setTimeout(r, 200))
      o = manager.getOrder(order.id)
    }
    const creds = await manager.certStore.lookup(names[0] ?? null)
    await manager.stop()
    return {
      image: PEBBLE_IMAGE,
      names,
      status: o?.status ?? 'missing',
      ...(o?.error ? { error: `${o.error}\n${lines.join('\n')}` } : {}),
      chain: creds ? describeChain(String(creds.cert)) : [],
      elapsedMs: Date.now() - started,
    }
  } finally {
    await http?.close()
    await container?.stop()
    await rm(work, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const result = await runPebble(process.argv.slice(2).length ? process.argv.slice(2) : undefined)
  process.stdout.write(`${summarize(result)}\n`)
  process.exitCode = result.status === 'valid' ? 0 : 1
}
/* node:coverage enable */
