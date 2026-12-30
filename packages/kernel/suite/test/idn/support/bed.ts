import { cp, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { definePlugin, dnsServiceRef, type Server } from 'haraka'
import {
  type Clock,
  clockServiceRef,
  type DnsAnswer,
  type DnsRecordMap,
  type DnsRecordType,
  type DnsResolver,
} from 'haraka/core'
import { createServer } from 'haraka-suite'
import { ApiClient } from '../../../src/admin-ui/api.ts'
import { AuthClient } from '../../../src/admin-ui/auth.ts'
import { DirectoryApi } from '../../../src/admin-ui/directory.ts'
import { OnboardApi } from '../../../src/admin-ui/onboard.ts'
import { memoryQueue } from '../../../../../../conformance/outbound/memory-queue.ts'
import { cookieFetch } from '../../admin-ui/support/http.ts'
import { Zone } from '../../admin-ui/support/zone.ts'

/** Names no client: the host resolver would query the network for a public client address and stall the greeting. */
const noPtr = definePlugin({ name: 'idn_no_ptr', hooks: { lookup_rdns: () => 'NXDOMAIN' } })

const repo = fileURLToPath(new URL('../../../../../../', import.meta.url))

export const OPERATOR = { username: 'admin@suite.test', password: 'admin-dev-password' }
export const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }

/** The IDN under test: U-label, A-label and the same name in the decomposed (NFD) form. */
export const IDN = {
  u: 'bücher.example',
  a: 'xn--bcher-kva.example',
  nfd: 'bu\u0308cher.example',
  upper: 'BÜCHER.example',
} as const

/** A test zone that records every name asked, as the resolver of the whole server. */
export class RecordingZone extends Zone {
  readonly asked: { name: string; type: string }[] = []
  override async resolve<K extends DnsRecordType>(
    name: string,
    type: K,
    ...rest: unknown[]
  ): Promise<DnsAnswer<DnsRecordMap[K]>> {
    this.asked.push({ name, type })
    return super.resolve(name, type, ...(rest as []))
  }
  names(type?: string): string[] {
    return this.asked.filter((q) => type === undefined || q.type === type).map((q) => q.name)
  }
}

export interface Api {
  readonly directory: DirectoryApi
  readonly onboard: OnboardApi
  readonly auth: AuthClient
  /** An authenticated request of the admin API; the body is JSON. */
  readonly raw: (method: string, path: string, body?: unknown) => Promise<Response>
}

export async function apiAs(url: string, who: { username: string; password: string }): Promise<Api> {
  const f = cookieFetch(url)
  const auth = new AuthClient(`${url}/auth`, f)
  await auth.login(who)
  const api = new ApiClient({ base: `${url}/api/v1`, csrf: auth.csrf, fetch: f })
  return {
    directory: new DirectoryApi(api),
    onboard: new OnboardApi(api),
    auth,
    raw: (method, p, body) =>
      f(`${url}/api/v1${p}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-csrf-token': auth.csrf() ?? '' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
  }
}

export interface Held {
  readonly from: string
  readonly to: readonly string[]
  /** The destination domain the queue will resolve MX for. */
  readonly domains: readonly string[]
  readonly raw: string
  readonly mailParams: Readonly<Record<string, string | true | undefined>>
}

export interface BedOptions {
  /** Config files (name -> content) appended to the copy's. */
  readonly files?: Readonly<Record<string, string>>
  /** No outbound service: mail for other domains stays in the memory queue (`held()`). */
  readonly hold?: boolean
  /** Services appended to the example's list (`lists`, `files`, ...). */
  readonly services?: readonly string[]
  /** Outbound goes to this smarthost port on 127.0.0.1 instead of resolving MX. */
  readonly relayPort?: number
  /** The server's clock; the real one when absent. */
  readonly clock?: Clock
}

export interface Bed {
  readonly server: Server
  readonly root: string
  readonly url: string
  readonly zone: RecordingZone
  readonly operator: Api
  /** The messages the memory queue holds for remote delivery (`hold: true`). */
  held(): Promise<Held[]>
  /** The OS-chosen port of a configured listener (`smtp:mx`, `imap`, `pop3`, `managesieve`, ...). */
  port(listener: RegExp | string): number
  close(): Promise<void>
}

/**
 * The real suite as `npm run dev:suite` runs it (a copy of examples/suite with every service, on OS-chosen ports
 * and temp data), with a recording DNS zone. `files` (name -> content) append to the copy's config files.
 */
export async function startBed(opts: BedOptions = {}): Promise<Bed> {
  const root = await mkdtemp(path.join(tmpdir(), 'haraka-idn-'))
  let server: Server | undefined
  try {
    await cp(path.join(repo, 'examples/suite'), root, { recursive: true })
    await symlink(path.join(repo, 'node_modules'), path.join(root, 'node_modules'))
    const dir = path.join(root, 'config')
    for (const file of await readdir(dir)) {
      if (!file.endsWith('.ini')) continue
      const text = await readFile(path.join(dir, file), 'utf8')
      await writeFile(
        path.join(dir, file),
        text
          .replace(/^port=\d+$/gm, 'port=0')
          .replace(/=127\.0\.0\.1:\d+$/gm, '=127.0.0.1:0')
          .replaceAll('../../.work/suite/', `${root}/data/`),
      )
    }
    await writeFile(path.join(dir, 'jmap.ini'), '[booking]\nper_ip=0\n')
    await writeFile(path.join(dir, 'log.ini'), '[main]\nlevel=warn\n')
    await writeFile(
      path.join(dir, 'auth.ini'),
      `${await readFile(path.join(dir, 'auth.ini'), 'utf8')}\n[main]\nscrypt_cost=10\n`,
    )
    await writeFile(
      path.join(dir, 'smtp.ini'),
      (await readFile(path.join(dir, 'smtp.ini'), 'utf8')).replaceAll(/tls=(starttls|implicit)/g, 'tls=none'),
    )
    await writeFile(path.join(dir, 'plugins'), `${await readFile(path.join(dir, 'plugins'), 'utf8')}\nidn_no_ptr\n`)
    if (opts.services?.length) {
      const services = await readFile(path.join(dir, 'services'), 'utf8')
      await writeFile(path.join(dir, 'services'), `${services.trimEnd()}\n${opts.services.join('\n')}\n`)
    }
    if (opts.hold) {
      const services = (await readFile(path.join(dir, 'services'), 'utf8')).split('\n').filter((l) => l !== 'outbound')
      await writeFile(path.join(dir, 'services'), services.join('\n'))
    }
    if (opts.relayPort !== undefined)
      await writeFile(
        path.join(dir, 'outbound.ini'),
        `[main]\nme=mail.suite.test\nlocal_mx_ok=true\n\n[relay]\nhost=127.0.0.1\nport=${opts.relayPort}\n`,
      )
    for (const [name, content] of Object.entries(opts.files ?? {})) await writeFile(path.join(dir, name), content)
    const queue = opts.hold ? memoryQueue() : undefined
    const zone = new RecordingZone()
    server = await createServer({
      config: { dir },
      plugins: [noPtr],
      ...(queue && { queue }),
      services: [
        { ref: dnsServiceRef, impl: zone as DnsResolver },
        ...(opts.clock ? [{ ref: clockServiceRef, impl: opts.clock }] : []),
      ],
      log: { sinks: [{ format: 'json', write: () => undefined }] },
    })
    await server.listen()
    const url = `http://127.0.0.1:${server.http?.port}`
    const operator = await apiAs(url, OPERATOR)
    const srv = server
    return {
      server: srv,
      root,
      url,
      zone,
      operator,
      held: async () => {
        if (queue === undefined) throw new Error('startBed({ hold: true }) to read the held queue')
        const out: Held[] = []
        for (const item of (await queue.list({}, { limit: 200 })).items) {
          out.push({
            from: item.mailFrom.address,
            to: item.rcpts.map((r) => r.address.address),
            domains: [item.destination.domain],
            raw: await new Response(await queue.body(item.id)).text(),
            mailParams: item.mailParams as Held['mailParams'],
          })
        }
        return out
      },
      port: (l) => {
        const hit = srv.listeners.find((x) => (typeof l === 'string' ? x.name === l : l.test(x.name)))
        if (hit === undefined) throw new Error(`no listener ${l}: ${srv.listeners.map((x) => x.name).join(', ')}`)
        return hit.port
      },
      close: async () => {
        await srv.close()
        await rm(root, { recursive: true, force: true })
      },
    }
  } catch (err) {
    await server?.close()
    await rm(root, { recursive: true, force: true })
    throw err
  }
}
