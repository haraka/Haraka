import { randomBytes } from 'node:crypto'
import { HarakaError, type Logger, type PrincipalId } from '#core'
import {
  type AuthPolicy,
  type AuthResult,
  Authenticator,
  conversation,
  createSaslService,
  type DirectoryBackend,
  fromResult,
  loginMechanism,
  type Principal,
  plainMechanism,
  type SaslContext,
  type SaslMechanism,
  type SaslService,
  text,
  utf8,
} from '#sasl'

/** v3 auth_base `passwd_ok`: the reply it would send, `{ code, message }` or the message alone. */
type Reply = { code?: unknown; message?: unknown } | string | null | undefined

type Check = (connection: unknown, user: string, secret: string, cb: (valid: unknown, reply?: Reply) => void) => void

/** A v3 auth plugin: it has auth/auth_base's credential checks (it inherits auth/auth_base, directly or not). */
export interface LegacyAuthPlugin {
  readonly name: string
  /** v3's plugin timeout (s), 0: none. */
  readonly timeout: number
  readonly check_plain_passwd: Check
  readonly check_cram_md5_passwd: Check
}

export const isLegacyAuth = (plugin: Record<string, unknown>): plugin is LegacyAuthPlugin & Record<string, unknown> =>
  typeof plugin.check_plain_passwd === 'function' &&
  typeof plugin.check_cram_md5_passwd === 'function' &&
  typeof plugin.select_auth_method === 'function'

/**
 * The plugin's verdict on one login. It throws when the plugin throws or does not answer within its timeout, and when
 * the plugin answers `cb(false, { code })` with a 4xx code: as in v3's auth_base `check_user` (haraka/Haraka#3745),
 * its backend could not check the password, so the Authenticator answers a temporary failure (454) that counts as no
 * failed login.
 */
function ask(plugin: LegacyAuthPlugin, check: Check, connection: unknown, user: string, secret: string) {
  return new Promise<boolean>((resolve, reject) => {
    const timer =
      plugin.timeout > 0
        ? setTimeout(() => reject(new Error(`${plugin.name} did not answer`)), plugin.timeout * 1000)
        : undefined
    try {
      check.call(plugin, connection, user, secret, (valid, reply) => {
        clearTimeout(timer)
        const code = typeof reply === 'object' ? reply?.code : undefined
        if (!valid && typeof code === 'number' && code >= 400 && code < 500) {
          reject(
            new HarakaError('AUTH_BACKEND', `${plugin.name} could not check the password (${code})`, {
              temporary: true,
            }),
          )
          return
        }
        resolve(Boolean(valid))
      })
    } catch (err) {
      clearTimeout(timer)
      reject(err)
    }
  })
}

const principal = (plugin: LegacyAuthPlugin, login: string): Principal => ({
  id: `${plugin.name}:${login}` as PrincipalId,
  kind: 'individual',
  name: login,
  tenant: null,
  account: null,
  emails: [],
  disabled: false,
})

/** Every login is a principal: the plugin's check_plain_passwd decides, with this session's v3 connection. */
function legacyDirectory(plugin: LegacyAuthPlugin, connection: unknown): DirectoryBackend {
  const prefix = `${plugin.name}:`
  return {
    name: plugin.name,
    capabilities: { write: false, scram: false, appPasswords: false, groups: false },
    principal: async (p) => principal(plugin, p.slice(prefix.length)),
    lookup: async (login) => principal(plugin, login),
    resolveAddress: async () => ({ type: 'unknown' }),
    domain: async () => null,
    verifyPassword: async (p, password) => ({
      ok: await ask(plugin, plugin.check_plain_passwd, connection, p.slice(prefix.length), password),
      credential: 'password',
    }),
  }
}

/** RFC 2195, answered by the plugin's check_cram_md5_passwd, which reads the challenge from `notes.auth_ticket` as in v3. */
function cramMd5(
  auth: Authenticator,
  plugin: LegacyAuthPlugin,
  connection: { notes: Record<string, unknown> },
): SaslMechanism {
  return {
    name: 'CRAM-MD5',
    requiresTls: false,
    channelBinding: false,
    verifies: ['password'],
    start: (ctx: SaslContext) =>
      conversation(async function* (initial) {
        if (initial?.length) return fromResult(auth.fail(ctx, '', 'CRAM-MD5', 'malformed'))
        const ticket = `<${randomBytes(16).toString('hex')}.${Date.now()}@${ctx.host}>`
        const response = text(yield utf8(ticket)) ?? ''
        const space = response.lastIndexOf(' ')
        const user = response.slice(0, space)
        const digest = response.slice(space + 1).toLowerCase()
        if (space < 1 || !/^[0-9a-f]{32}$/.test(digest))
          return fromResult(auth.fail(ctx, user, 'CRAM-MD5', 'malformed'))
        const malformed = auth.refuseControls(ctx, 'CRAM-MD5', user)
        if (malformed) return fromResult(malformed)
        connection.notes.auth_ticket = ticket
        let result: AuthResult
        try {
          result = (await ask(plugin, plugin.check_cram_md5_passwd, connection, user, digest))
            ? auth.succeed(ctx, principal(plugin, user), user, 'CRAM-MD5', 'password')
            : auth.fail(ctx, user, 'CRAM-MD5', 'bad-credentials')
        } catch (err) {
          auth.log(ctx).error(`${plugin.name}: ${(err as Error).message}`)
          result = auth.fail(ctx, user, 'CRAM-MD5', 'temporary')
        }
        return fromResult(result)
      }),
  }
}

/**
 * SMTP AUTH for one session through a v3 auth plugin. v4 runs the exchange (and its rules: TLS first unless `policy`
 * allows plaintext, no control characters); the plugin's check_plain_passwd and check_cram_md5_passwd decide, for the
 * methods its capabilities hook put in `notes.allowed_auth_methods`.
 */
export function legacyAuthSasl(
  plugin: LegacyAuthPlugin,
  connection: { notes: Record<string, unknown> },
  log: Logger,
  policy?: Partial<AuthPolicy>,
): SaslService {
  const auth = new Authenticator({ directory: legacyDirectory(plugin, connection), log, policy })
  const service = createSaslService({
    authenticator: auth,
    mechanisms: [plainMechanism(auth), loginMechanism(auth), cramMd5(auth, plugin, connection)],
  })
  const allowed = (mechanism: string) =>
    ((connection.notes.allowed_auth_methods ?? []) as unknown[]).some((m) => String(m).toUpperCase() === mechanism)
  return {
    ...service,
    start: (mechanism, ctx) => (allowed(mechanism.toUpperCase()) ? service.start(mechanism, ctx) : null),
  }
}
