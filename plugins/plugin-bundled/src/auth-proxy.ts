import {
  Authenticator,
  authPolicyRef,
  createSaslService,
  type DirectoryBackend,
  loginMechanism,
  type Principal,
  plainMechanism,
  saslServiceRef,
} from '@haraka/sasl'
import type { Logger, PrincipalId, SetupEnv, StandardSchemaV1 } from '@haraka/core'
import { hostList, SmtpClient } from '@haraka/outbound'
import { definePlugin } from './define.ts'
import { openDownstream, TLS_MODES, type TlsMode } from './downstream.ts'
import type { ForwardConfig } from './smtp-forward.ts'

/** `host[:port]` → host and port (25), IPv6 in brackets, as haraka-net-utils Endpoint parsed them. */
export function parseHost(text: string): { host: string; port: number } {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(text) ?? /^([^:]+)(?::(\d+))?$/.exec(text)
  return m ? { host: m[1] as string, port: m[2] === undefined ? 25 : Number(m[2]) } : { host: text, port: 25 }
}

const split = (v: unknown) =>
  String(v ?? '')
    .split(/[,; ]+/)
    .filter(Boolean)

/** `[main] tls`, else the deprecated `enable_tls` (`true` opportunistic, `false` none), else `verified` (v3 #3679). */
export function tlsMode(main: Record<string, unknown> = {}): TlsMode {
  const tls = String(main.tls ?? '').toLowerCase()
  if (TLS_MODES.includes(tls)) return tls as TlsMode
  if (main.enable_tls === undefined) return 'verified'
  return /^(true|yes|on|1)$/i.test(String(main.enable_tls)) ? 'opportunistic' : 'none'
}

/**
 * Tries `user`/`password` with AUTH on each host in turn; a host that cannot be reached, does not answer, or does not
 * meet `tls` moves on to the next, a refusal is final.
 */
export async function proxyAuth(
  hosts: readonly string[],
  user: string,
  password: string,
  log: Logger,
  tls: TlsMode = 'verified',
): Promise<boolean> {
  for (const text of hosts) {
    const { host, port } = parseHost(text)
    const cfg: ForwardConfig = {
      main: {
        host,
        port,
        tls,
        enable_outbound: false,
        auth_user: user,
        auth_pass: password,
        check_sender: false,
        check_recipient: false,
        one_message_per_rcpt: false,
        domain_selector: 'rcpt_to',
        connect_timeout: 30,
      },
      tls: { rejectUnauthorized: false, no_tls_hosts: hostList([]), force_tls_hosts: hostList([]) },
      routes: new Map(),
    }
    const out = await openDownstream(cfg, cfg.main, { helo: 'auth-proxy', log })
    if (out instanceof SmtpClient) {
      void out.quit()
      return true
    }
    if (!out.ok && !out.temporary) return false
  }
  return false
}

const principal = (user: string): Principal => ({
  id: `proxy:${user}` as PrincipalId,
  kind: 'individual',
  name: user,
  tenant: null,
  account: null,
  emails: [],
  disabled: false,
})

/** A directory that knows a login when `hostsFor` names hosts for it and checks its password there. */
export function proxyDirectory(
  hostsFor: (user: string) => readonly string[],
  log: Logger,
  tls: TlsMode = 'verified',
): DirectoryBackend {
  return {
    name: 'auth_proxy',
    capabilities: { write: false, scram: false, appPasswords: false, groups: false },
    principal: async (p) => (hostsFor(p.slice(6)).length ? principal(p.slice(6)) : null),
    lookup: async (login) => (hostsFor(login).length ? principal(login) : null),
    resolveAddress: async () => ({ type: 'unknown' }),
    domain: async () => null,
    async verifyPassword(p, password) {
      const user = p.slice(6)
      const hosts = hostsFor(user)
      // v3: the full user@domain first, then the local part
      let ok = await proxyAuth(hosts, user, password, log, tls)
      if (!ok && user.includes('@'))
        ok = await proxyAuth(hosts, user.slice(0, user.lastIndexOf('@')), password, log, tls)
      return { ok, credential: 'password' }
    },
  }
}

function provide(env: Pick<SetupEnv<unknown>, 'log' | 'provideService' | 'services'>, d: DirectoryBackend) {
  const auth = new Authenticator({ directory: d, log: env.log, policy: env.services.find(authPolicyRef) })
  const mechanisms = [plainMechanism(auth), loginMechanism(auth)]
  env.provideService(saslServiceRef, createSaslService({ authenticator: auth, mechanisms }))
}

interface ProxyConfig {
  readonly tls: TlsMode
  readonly domains: ReadonlyMap<string, readonly string[]>
}

/** auth_proxy.ini `[main] tls`, `[domains] domain = host[:port] …`. */
export const authProxySchema: StandardSchemaV1<unknown, ProxyConfig> = {
  '~standard': {
    version: 1,
    vendor: 'haraka',
    validate(input) {
      const ini = (input ?? {}) as Record<string, Record<string, unknown>>
      const domains = new Map(Object.entries(ini.domains ?? {}).map(([d, h]) => [d.toLowerCase(), split(h)]))
      return { value: { tls: tlsMode(ini.main), domains } }
    },
  },
}

/**
 * Native `auth/auth_proxy`: a login `user@domain` is checked by AUTH PLAIN/LOGIN against the hosts auth_proxy.ini lists
 * for its domain. Provides the SASL service; PLAIN and LOGIN after TLS, unless auth.ini `plaintext_without_tls`.
 */
export const authProxyPlugin = definePlugin<ProxyConfig>({
  name: 'auth/auth_proxy',
  config: { file: 'auth_proxy.ini', schema: authProxySchema },
  setup(env) {
    const { tls, domains } = env.config
    const hostsFor = (user: string) => domains.get(user.slice(user.lastIndexOf('@') + 1).toLowerCase()) ?? []
    provide(
      env,
      proxyDirectory((u) => (u.includes('@') ? hostsFor(u) : []), env.log, tls),
    )
  },
})

interface BridgeConfig {
  readonly tls: TlsMode
  readonly hosts: readonly string[]
}

/** smtp_bridge.ini `[main] host`, `port`, `tls` (v3 read `tls` from auth_proxy.ini). */
export const authBridgeSchema: StandardSchemaV1<unknown, BridgeConfig> = {
  '~standard': {
    version: 1,
    vendor: 'haraka',
    validate(input) {
      const main = ((input ?? {}) as Record<string, Record<string, unknown>>).main ?? {}
      return { value: { tls: tlsMode(main), hosts: main.host ? [`${main.host}:${main.port ?? 25}`] : [] } }
    },
  },
}

/** Native `auth/auth_bridge`: every login is checked by AUTH against smtp_bridge.ini's host. */
export const authBridgePlugin = definePlugin<BridgeConfig>({
  name: 'auth/auth_bridge',
  config: { file: 'smtp_bridge.ini', schema: authBridgeSchema },
  setup(env) {
    const { tls, hosts } = env.config
    provide(
      env,
      proxyDirectory(() => hosts, env.log, tls),
    )
  },
})
