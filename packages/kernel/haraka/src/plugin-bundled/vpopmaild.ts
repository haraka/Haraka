import net from 'node:net'
import { v3True } from '@haraka/config/schema'
import {
  Authenticator,
  authPolicyRef,
  createSaslService,
  type DirectoryBackend,
  loginMechanism,
  plainMechanism,
  saslServiceRef,
} from '#sasl'
import { HarakaError, hasControl, type Logger, type PrincipalId, type StandardSchemaV1 } from '#core'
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
      const constrain = m.constrain_sender === undefined || v3True(m.constrain_sender)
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

/** All one vpopmaild session gets, connect included. */
const SESSION_TIMEOUT_MS = 30_000

/**
 * vpopmaild's verdict on a login. `true`: `+OK` to `slogin`. `false`: `slogin` was answered, and not with `+OK`; or
 * the credential has a control character or a space and was refused before connecting. `'unavailable'`: the session
 * ended before that answer (RFC 4954 §6: a temporary failure, not a wrong password).
 */
export type VpopmaildVerdict = boolean | 'unavailable'

/**
 * vpopmaild's `slogin user password` (v3 check_plain_passwd): one `+OK` line greets, the `+OK` to `slogin` logs in.
 * `timeoutMs` is one deadline for the whole session: bytes that keep coming do not extend it.
 */
export function vpopmaildLogin(
  target: VpopmaildTarget,
  user: string,
  password: string,
  log: Logger,
  timeoutMs = SESSION_TIMEOUT_MS,
): Promise<VpopmaildVerdict> {
  if (unsafe(user) || unsafe(password)) return Promise.resolve(false)
  return new Promise((resolve) => {
    const socket = net.connect(target.port, target.host)
    let buf = ''
    let lines = 0
    let done = false
    const finish = (verdict: VpopmaildVerdict) => {
      if (done) return
      done = true
      clearTimeout(deadline)
      // a hung vpopmaild never answers a half-close, so a failed session is dropped
      if (verdict === true) socket.end()
      else socket.destroy()
      resolve(verdict)
    }
    const deadline = setTimeout(() => finish('unavailable'), timeoutMs)
    socket.setEncoding('utf8')
    socket.on('error', (err) => {
      log.warn(`vpopmaild ${target.host}:${target.port}: ${err.message}`)
      finish('unavailable')
    })
    socket.on('close', () => finish('unavailable'))
    socket.on('data', (d: string) => {
      buf += d
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        if (nl > MAX_LINE_BYTES) {
          socket.destroy()
          return finish('unavailable')
        }
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        // only the answer to `slogin` judges the password; a greeting that is not `+OK` is no answer
        if (!line.startsWith('+OK')) return finish(lines === 0 ? 'unavailable' : false)
        if (++lines === 1) {
          socket.write(`slogin ${user} ${password}\r\n`)
          continue
        }
        socket.write('quit\r\n')
        return finish(true)
      }
      if (buf.length > MAX_LINE_BYTES) {
        socket.destroy()
        return finish('unavailable')
      }
    })
  })
}

/** Any login vpopmaild can be sent is a principal; its password is checked with vpopmaild at `targetOf(login)`. */
export function vpopmaildDirectory(
  targetOf: (login: string) => VpopmaildTarget,
  log: Logger,
  timeoutMs = SESSION_TIMEOUT_MS,
): DirectoryBackend {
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
      const target = targetOf(user)
      const verdict = await vpopmaildLogin(target, user, password, log, timeoutMs)
      // thrown, not returned as a failed check: the Authenticator then answers a temporary failure and tells no
      // failure sink
      if (verdict === 'unavailable')
        throw new HarakaError('AUTH_BACKEND', `vpopmaild ${target.host}:${target.port} unavailable`, {
          temporary: true,
        })
      return { ok: verdict, credential: 'password' }
    },
  }
}

/**
 * Native `auth/auth_vpopmaild`: logins checked with vpopmaild (`[main]` or the login's domain section), PLAIN and LOGIN
 * after TLS (unless auth.ini `plaintext_without_tls`); `constrain_sender` as v3. CRAM-MD5 through the `sysadmin` account is not ported.
 * `timeoutMs` is all one vpopmaild session gets.
 */
export function vpopmaildPlugin(timeoutMs = SESSION_TIMEOUT_MS) {
  return definePlugin<VpopmaildConfig>({
    name: 'auth/auth_vpopmaild',
    config: { file: 'auth_vpopmaild.ini', schema: vpopmaildSchema },
    async setup(env) {
      await tldReady
      const cfg = env.config
      const targetOf = (user: string) =>
        cfg.domains.get(user.slice(user.lastIndexOf('@') + 1).toLowerCase()) ?? cfg.main
      const directory = vpopmaildDirectory(targetOf, env.log, timeoutMs)
      const auth = new Authenticator({ directory, log: env.log, policy: env.services.find(authPolicyRef) })
      const mechanisms = [plainMechanism(auth), loginMechanism(auth)]
      env.provideService(saslServiceRef, createSaslService({ authenticator: auth, mechanisms }))
    },
    hooks: {
      mail: (ctx, from) =>
        ctx.config.constrainSender ? constrainSender(ctx.session.auth?.username, from, localDomain(ctx)) : undefined,
    },
  })
}
