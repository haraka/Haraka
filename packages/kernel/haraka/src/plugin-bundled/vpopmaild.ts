import net from 'node:net'
import {
  Authenticator,
  authPolicyRef,
  createSaslService,
  type DirectoryBackend,
  loginMechanism,
  plainMechanism,
  saslServiceRef,
} from '#sasl'
import { hasControl, type Logger, type PrincipalId, type StandardSchemaV1 } from '#core'
import { definePlugin } from './define.ts'
import { constrainSender, localDomain, tldReady } from './flat-file.ts'

export interface VpopmaildTarget {
  readonly host: string
  readonly port: number
}

export interface VpopmaildConfig {
  readonly main: VpopmaildTarget
  readonly domains: ReadonlyMap<string, VpopmaildTarget>
  readonly constrainSender: boolean
}

/** auth_vpopmaild.ini as v3 read it: `[main]` host (127.0.0.1), port (89), constrain_sender (true); a section per domain. */
export const vpopmaildSchema: StandardSchemaV1<unknown, VpopmaildConfig> = {
  '~standard': {
    version: 1,
    vendor: 'haraka',
    validate(input) {
      const ini = (input ?? {}) as Record<string, Record<string, unknown>>
      const target = (s: Record<string, unknown>, base: VpopmaildTarget): VpopmaildTarget => ({
        host: s.host ? String(s.host) : base.host,
        port: s.port ? Number(s.port) : base.port,
      })
      const m = ini.main ?? {}
      const main = target(m, { host: '127.0.0.1', port: 89 })
      const domains = new Map<string, VpopmaildTarget>()
      for (const [name, s] of Object.entries(ini)) if (name !== 'main') domains.set(name.toLowerCase(), target(s, main))
      const constrain =
        m.constrain_sender === undefined || /^(true|yes|ok|enabled|on|1)$/i.test(String(m.constrain_sender))
      return { value: { main, domains, constrainSender: constrain } }
    },
  },
}

/**
 * vpopmaild reads one command per line and splits it on spaces: a line break in a credential would start a second
 * command in the session, a space would shift `slogin`'s arguments.
 */
const unsafe = (s: string) => hasControl(s) || s.includes(' ')
const MAX_LINE_BYTES = 4096

/**
 * vpopmaild's `slogin user password` (v3 check_plain_passwd): true on `+OK` after the `+OK` greeting. Any other
 * answer, a closed connection or 30 s without one is a failed login, as is a credential with a control character or a
 * space, which is refused before connecting.
 */
export function vpopmaildLogin(
  target: VpopmaildTarget,
  user: string,
  password: string,
  log: Logger,
  timeoutMs = 30_000,
): Promise<boolean> {
  if (unsafe(user) || unsafe(password)) return Promise.resolve(false)
  return new Promise((resolve) => {
    const socket = net.connect(target.port, target.host)
    let buf = ''
    let lines = 0
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      socket.end()
      resolve(ok)
    }
    socket.setEncoding('utf8')
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.on('error', (err) => {
      log.warn(`vpopmaild ${target.host}:${target.port}: ${err.message}`)
      finish(false)
    })
    socket.on('close', () => finish(false))
    socket.on('data', (d: string) => {
      buf += d
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        if (nl > MAX_LINE_BYTES) {
          socket.destroy()
          return finish(false)
        }
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!line.startsWith('+OK')) return finish(false)
        if (++lines === 1) {
          socket.write(`slogin ${user} ${password}\r\n`)
          continue
        }
        socket.write('quit\r\n')
        return finish(true)
      }
      if (buf.length > MAX_LINE_BYTES) {
        socket.destroy()
        return finish(false)
      }
    })
  })
}

/** Any login vpopmaild can be sent is a principal; its password is checked with vpopmaild at `targetOf(login)`. */
export function vpopmaildDirectory(targetOf: (login: string) => VpopmaildTarget, log: Logger): DirectoryBackend {
  return {
    name: 'vpopmaild',
    capabilities: { write: false, scram: false, appPasswords: false, groups: false },
    principal: async () => null,
    lookup: async (login) =>
      unsafe(login)
        ? null
        : {
            id: `vpopmaild:${login}` as PrincipalId,
            kind: 'individual',
            name: login,
            tenant: null,
            account: null,
            emails: [],
            disabled: false,
          },
    resolveAddress: async () => ({ type: 'unknown' }),
    domain: async () => null,
    async verifyPassword(p, password) {
      const user = p.slice('vpopmaild:'.length)
      return { ok: await vpopmaildLogin(targetOf(user), user, password, log), credential: 'password' }
    },
  }
}

/**
 * Native `auth/auth_vpopmaild`: logins checked with vpopmaild (`[main]` or the login's domain section), PLAIN and LOGIN
 * after TLS (unless auth.ini `plaintext_without_tls`); `constrain_sender` as v3. CRAM-MD5 through the `sysadmin` account is not ported.
 */
export const vpopmaildPlugin = definePlugin<VpopmaildConfig>({
  name: 'auth/auth_vpopmaild',
  config: { file: 'auth_vpopmaild.ini', schema: vpopmaildSchema },
  async setup(env) {
    await tldReady
    const cfg = env.config
    const targetOf = (user: string) => cfg.domains.get(user.slice(user.lastIndexOf('@') + 1).toLowerCase()) ?? cfg.main
    const directory = vpopmaildDirectory(targetOf, env.log)
    const auth = new Authenticator({ directory, log: env.log, policy: env.services.find(authPolicyRef) })
    const mechanisms = [plainMechanism(auth), loginMechanism(auth)]
    env.provideService(saslServiceRef, createSaslService({ authenticator: auth, mechanisms }))
  },
  hooks: {
    mail: (ctx, from) =>
      ctx.config.constrainSender ? constrainSender(ctx.session.auth?.username, from, localDomain(ctx)) : undefined,
  },
})
