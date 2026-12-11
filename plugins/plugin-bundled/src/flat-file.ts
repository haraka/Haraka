import { timingSafeEqual } from 'node:crypto'
import {
  Authenticator,
  authPolicyRef,
  cramMd5Contexts,
  cramMd5Mechanism,
  createSaslService,
  type DirectoryBackend,
  loginMechanism,
  type Principal,
  plainMechanism,
  saslServiceRef,
} from '@haraka/sasl'
import { type Address, type PrincipalId, reject, type StandardSchemaV1 } from '@haraka/core'
import { get_organizational_domain, ready } from '@haraka/tld'
import { definePlugin } from './define.ts'

export interface FlatFileConfig {
  /** `[core] methods`: the SASL mechanisms offered, in order. */
  readonly methods: readonly string[]
  readonly constrainSender: boolean
  readonly users: ReadonlyMap<string, string>
}

/** auth_flat_file.ini as v3 read it: `[core] methods`, `constrain_sender` (default true), `[users] name=password`. */
export const flatFileSchema: StandardSchemaV1<unknown, FlatFileConfig> = {
  '~standard': {
    version: 1,
    vendor: 'haraka',
    validate(input) {
      const ini = (input ?? {}) as Record<string, Record<string, unknown>>
      const core = ini.core ?? {}
      const methods = String(core.methods ?? '')
        .split(',')
        .map((m) => m.trim().toUpperCase())
        .filter(Boolean)
      const constrain =
        core.constrain_sender === undefined || /^(true|yes|ok|enabled|on|1)$/i.test(String(core.constrain_sender))
      const users = new Map(Object.entries(ini.users ?? {}).map(([u, p]) => [u, String(p)]))
      return { value: { methods, constrainSender: constrain, users } }
    },
  },
}

// haraka-tld: v3's organizational-domain rules for constrain_sender. The suffix lists load asynchronously; before
// `ready` resolves every lookup answers null.
export const tldReady = ready
const getOrganizationalDomain = (host: string) => get_organizational_domain(host)

/**
 * v3 auth_base `constrain_sender`: a MAIL FROM whose organizational domain differs from a qualified login's is refused.
 */
export function constrainSender(login: string | undefined, from: Address) {
  if (!login?.includes('@') || from.host === null) return
  const authOd = getOrganizationalDomain(login.split('@').pop() as string)
  const envOd = getOrganizationalDomain(from.host)
  if (authOd === envOd) return
  return reject(550, '5.7.1', `Envelope domain '${envOd}' doesn't match AUTH domain '${authOd}'`)
}

const id = (user: string) => `flat_file:${user}` as PrincipalId

/** A read-only directory of the `[users]` section: logins only, no mailboxes, no domains. */
export function flatFileDirectory(users: () => ReadonlyMap<string, string>): DirectoryBackend {
  const principal = (user: string): Principal | null =>
    users().has(user)
      ? { id: id(user), kind: 'individual', name: user, tenant: null, account: null, emails: [], disabled: false }
      : null
  const password = (p: PrincipalId) => users().get(p.slice('flat_file:'.length))
  return {
    name: 'flat_file',
    capabilities: { write: false, scram: false, appPasswords: false, groups: false },
    principal: async (p) => principal(p.slice('flat_file:'.length)),
    lookup: async (login) => principal(login),
    resolveAddress: async () => ({ type: 'unknown' }),
    domain: async () => null,
    async verifyPassword(p, given) {
      const want = Buffer.from(password(p) ?? '')
      const got = Buffer.from(given)
      return { ok: want.length > 0 && want.length === got.length && timingSafeEqual(want, got), credential: 'password' }
    },
    cramMd5: async (p) => cramMd5Contexts(Buffer.from(password(p) ?? '')),
  }
}

/**
 * Native `auth/flat_file`: the users of auth_flat_file.ini log in over SMTP AUTH as in v3 (PLAIN, LOGIN, CRAM-MD5 as
 * `[core] methods` lists them; others are ignored), through a SASL service this plugin provides. Users load at boot. As everywhere in v4, SMTP AUTH is offered
 * only after TLS, unless auth.ini `plaintext_without_tls`. `constrain_sender` refuses a MAIL FROM whose organizational domain differs from the login's.
 */
export function flatFilePlugin() {
  return definePlugin<FlatFileConfig>({
    name: 'auth/flat_file',
    config: { file: 'auth_flat_file.ini', schema: flatFileSchema },
    async setup(env) {
      await tldReady
      const users = env.config.users
      const auth = new Authenticator({
        directory: flatFileDirectory(() => users),
        log: env.log,
        policy: env.services.find(authPolicyRef),
      })
      const all = { PLAIN: plainMechanism(auth), LOGIN: loginMechanism(auth), 'CRAM-MD5': cramMd5Mechanism(auth) }
      const mechanisms = env.config.methods.flatMap((m) => (Object.hasOwn(all, m) ? [all[m as keyof typeof all]] : []))
      env.provideService(saslServiceRef, createSaslService({ authenticator: auth, mechanisms }))
    },
    hooks: {
      mail: (ctx, from) => (ctx.config.constrainSender ? constrainSender(ctx.session.auth?.username, from) : undefined),
    },
  })
}
