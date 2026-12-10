import type { AuthIdentity, AccountId, DomainName, PrincipalId } from '@haraka/core'
import type { AuthFailureReason, AuthResult, SaslContext, SaslExchange, SaslService, SaslStep } from '@haraka/auth'

export interface FixtureUser {
  readonly password: string
  /** Default: the user name. `null`: a principal without a mail account. */
  readonly account?: string | null
  /** Every attempt fails with this reason, whatever the password. */
  readonly failure?: AuthFailureReason
}

export interface FixtureSaslOptions {
  readonly users: Readonly<Record<string, FixtureUser>>
  /** Offer PLAIN and LOGIN only over TLS, as a policy-filtering SaslService does. */
  readonly passwordNeedsTls?: boolean
  /** PLAIN success carries additional data (RFC 5034 §4), so the client must send an empty line. */
  readonly successData?: boolean
}

const identity = (username: string, account: string | null, mechanism: string): AuthIdentity => ({
  principal: username as PrincipalId,
  account: account as AccountId | null,
  username,
  authzid: null,
  mechanism,
  credential: 'password',
  tenant: null,
  domain: 'example.com' as DomainName,
})

/** An in-memory SaslService over a user → password map, with real PLAIN and LOGIN exchanges. */
export function fixtureSasl(opts: FixtureSaslOptions): SaslService & { readonly attempts: string[] } {
  const attempts: string[] = []
  const verify = (username: string, password: string, mechanism: string): AuthResult => {
    attempts.push(username)
    const user = opts.users[username]
    if (!user) return { ok: false, reason: 'unknown-user' }
    if (user.failure) return { ok: false, reason: user.failure }
    if (user.password !== password) return { ok: false, reason: 'bad-credentials' }
    return { ok: true, identity: identity(username, user.account === undefined ? username : user.account, mechanism) }
  }
  const finish = (result: AuthResult): SaslStep =>
    result.ok
      ? opts.successData
        ? { type: 'success', identity: result.identity, data: Buffer.from('welcome') }
        : { type: 'success', identity: result.identity }
      : { type: 'failure', reason: result.reason }
  const empty = new Uint8Array(0)

  const plain = (): SaslExchange => {
    let done = false
    return {
      async step(response) {
        if (done) return { type: 'failure', reason: 'malformed' }
        if (response === null) return { type: 'challenge', data: empty }
        done = true
        const [, authcid, password, extra] = Buffer.from(response).toString('utf8').split('\0')
        if (authcid === undefined || password === undefined || extra !== undefined)
          return { type: 'failure', reason: 'malformed' }
        return finish(verify(authcid, password, 'PLAIN'))
      },
      abort() {},
    }
  }

  const login = (): SaslExchange => {
    let username: string | null = null
    return {
      async step(response) {
        if (response === null) return { type: 'challenge', data: Buffer.from('Username:') }
        if (username === null) {
          username = Buffer.from(response).toString('utf8')
          return { type: 'challenge', data: Buffer.from('Password:') }
        }
        return finish(verify(username, Buffer.from(response).toString('utf8'), 'LOGIN'))
      },
      abort() {},
    }
  }

  return {
    attempts,
    mechanisms(ctx: SaslContext) {
      return opts.passwordNeedsTls && !ctx.tls ? [] : ['PLAIN', 'LOGIN']
    },
    start(mechanism, ctx) {
      if (opts.passwordNeedsTls && !ctx.tls) return null
      if (mechanism === 'PLAIN') return plain()
      if (mechanism === 'LOGIN') return login()
      return null
    },
    async verifyPassword(username, password) {
      return verify(username, password, 'PASSWORD')
    },
  }
}
