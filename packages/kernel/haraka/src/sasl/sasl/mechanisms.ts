import { randomBytes } from 'node:crypto'
import type { SaslContext, SaslMechanism } from '../sasl.ts'
import type { Authenticator } from './authenticator.ts'
import { conversation, EMPTY, failure, fromResult, text, utf8 } from './exchange.ts'
import {
  type ChannelBindingType,
  DEFAULT_SCRAM_ITERATIONS,
  decoySecrets,
  newNonce,
  parseClientFinal,
  parseClientFirst,
  parseGs2,
  serverFirst,
  verifyProof,
} from './scram.ts'

/** RFC 4616. */
export function plainMechanism(auth: Authenticator): SaslMechanism {
  return {
    name: 'PLAIN',
    requiresTls: !auth.policy.plaintextWithoutTls,
    channelBinding: false,
    verifies: ['password'],
    start: (ctx) =>
      conversation(async function* (initial, signal) {
        const message = text(initial ?? (yield EMPTY))
        const parts = message?.split('\0')
        if (parts?.length !== 3) return fromResult(auth.fail(ctx, '', 'PLAIN', 'malformed'))
        const [authzid, authcid, password] = parts as [string, string, string]
        if (!authcid || !password) return fromResult(auth.fail(ctx, authcid, 'PLAIN', 'malformed'))
        const result = await auth.password(ctx, 'PLAIN', authcid, password, authzid || null, {}, signal())
        return fromResult(result)
      }),
  }
}

/** draft-murchison-sasl-login: two prompts; an initial response carries the username. */
export function loginMechanism(auth: Authenticator): SaslMechanism {
  return {
    name: 'LOGIN',
    requiresTls: !auth.policy.plaintextWithoutTls,
    channelBinding: false,
    verifies: ['password'],
    start: (ctx) =>
      conversation(async function* (initial, signal) {
        const username = text(initial?.length ? initial : yield utf8('Username:'))
        const password = text(yield utf8('Password:'))
        if (!username || !password) return fromResult(auth.fail(ctx, username ?? '', 'LOGIN', 'malformed'))
        return fromResult(await auth.password(ctx, 'LOGIN', username, password, null, {}, signal()))
      }),
  }
}

export interface ScramOptions {
  /** Keys decoy secrets for unknown users; stable across restarts so a probe sees the same salt. */
  readonly serverSecret: Uint8Array
  readonly iterations?: number
  readonly nonce?: () => string
}

/** The channel bindings this connection can offer (RFC 9266 tls-exporter needs TLS 1.3). */
export function channelBindings(ctx: SaslContext): Map<ChannelBindingType, () => Uint8Array> {
  const out = new Map<ChannelBindingType, () => Uint8Array>()
  const tls = ctx.tls
  if (!tls) return out
  if (tls.version === 'TLSv1.3') out.set('tls-exporter', () => tls.exportChannelBinding())
  const endPoint = ctx.tlsServerEndPoint
  if (endPoint) out.set('tls-server-end-point', () => endPoint)
  return out
}

/** RFC 5802 + RFC 7677 SCRAM-SHA-256, and with `plus` the channel-binding variant (RFC 5802 §6, RFC 9266). */
export function scramMechanism(auth: Authenticator, options: ScramOptions, plus = false): SaslMechanism {
  const name = plus ? 'SCRAM-SHA-256-PLUS' : 'SCRAM-SHA-256'
  const iterations = options.iterations ?? DEFAULT_SCRAM_ITERATIONS
  const nonce = options.nonce ?? newNonce
  return {
    name,
    requiresTls: false,
    channelBinding: plus,
    verifies: ['scram'],
    start: (ctx) =>
      conversation(async function* (initial, signal) {
        const first = parseClientFirst(text(initial ?? (yield EMPTY)) ?? '')
        if (!first) return failure('malformed', utf8('e=other-error'))
        const fail = (reason: Parameters<Authenticator['fail']>[3], e: string) =>
          fromResult(auth.fail(ctx, first.username, name, reason), utf8(`e=${e}`))
        const bindings = channelBindings(ctx)
        const { flag, cbType } = first.gs2
        if (plus !== (flag === 'p'))
          return fail('malformed', plus ? 'channel-binding-not-supported' : 'server-does-support-channel-binding')
        // `y` means the client could bind but believes the server cannot: a downgrade when this server could (§6).
        if (flag === 'y' && bindings.size > 0) return fail('malformed', 'server-does-support-channel-binding')
        const binding = cbType === null ? undefined : bindings.get(cbType as ChannelBindingType)
        if (cbType !== null && !binding) return fail('malformed', 'unsupported-channel-binding-type')
        const controls = auth.refuseControls(ctx, name, first.username, first.gs2.authzid)
        if (controls) return fromResult(controls, utf8('e=invalid-username-encoding'))
        const refused = await auth.throttled(ctx, first.username, signal(), name)
        if (refused) return fromResult(refused)
        const found = await auth.scram(first.username, signal())
        const secrets =
          typeof found === 'string' ? decoySecrets(options.serverSecret, first.username, iterations) : found.secrets
        const combined = first.nonce + nonce()
        const serverFirstMessage = serverFirst(combined, secrets)
        const final = parseClientFinal(text(yield utf8(serverFirstMessage)) ?? '')
        if (!final) return fail('malformed', 'other-error')
        if (final.nonce !== combined) return fail('malformed', 'other-error')
        const expectedBinding = Buffer.concat([Buffer.from(first.gs2.raw), binding?.() ?? EMPTY])
        if (!expectedBinding.equals(final.channelBinding)) return fail('bad-credentials', 'channel-bindings-dont-match')
        const authMessage = `${first.bare},${serverFirstMessage},${final.withoutProof}`
        const signature = verifyProof(secrets, authMessage, final.proof)
        if (typeof found === 'string') return fail(found, 'invalid-proof')
        if (!signature || auth.lockedOut(ctx, first.username)) return fail('bad-credentials', 'invalid-proof')
        if (found.principal.disabled) return fail('disabled', 'other-error')
        if (!(await auth.authorize(found.principal.id, first.gs2.authzid, signal())))
          return fail('bad-credentials', 'invalid-proof')
        const result = auth.succeed(ctx, found.principal, first.username, name, 'password', {
          authzid: first.gs2.authzid,
        })
        return fromResult(result, utf8(`v=${signature.toString('base64')}`))
      }),
  }
}

export interface OAuthOptions {
  /** RFC 7628 §3.2.2 `openid-configuration` in the error challenge. */
  readonly openidConfiguration?: string
  readonly scope?: string
}

const BEARER = /^auth=Bearer +(\S+)$/i

/** RFC 7628 OAUTHBEARER: GS2 header, then `\x01`-separated key=value pairs. */
export function oauthBearerMechanism(auth: Authenticator, options: OAuthOptions = {}): SaslMechanism {
  return {
    name: 'OAUTHBEARER',
    requiresTls: true,
    channelBinding: false,
    verifies: ['token'],
    start: (ctx) =>
      conversation(async function* (initial, signal) {
        const message = text(initial ?? (yield EMPTY)) ?? ''
        const gs2 = parseGs2(message)
        const pairs = gs2?.rest.split('\x01')
        // RFC 7628 §3.1: `gs2-header kvsep *(kvpair) kvsep`, so the pairs start empty and end with two empties.
        if (!gs2 || gs2.gs2.flag === 'p' || !pairs || pairs[0] !== '' || pairs.at(-1) !== '' || pairs.at(-2) !== '') {
          return fromResult(auth.fail(ctx, '', 'OAUTHBEARER', 'malformed'))
        }
        const token = pairs.map((p) => BEARER.exec(p)?.[1]).find((t) => t !== undefined)
        if (!token) return fromResult(auth.fail(ctx, gs2.gs2.authzid ?? '', 'OAUTHBEARER', 'malformed'))
        const result = await auth.token(ctx, 'OAUTHBEARER', token, gs2.gs2.authzid, signal())
        if (result.ok || result.reason === 'temporary' || result.reason === 'too-many-attempts')
          return fromResult(result)
        const status = {
          status: 'invalid_token',
          ...(options.scope ? { scope: options.scope } : {}),
          ...(options.openidConfiguration ? { 'openid-configuration': options.openidConfiguration } : {}),
        }
        // §3.2.3: the client answers the error challenge with a lone %x01, then the server fails.
        yield utf8(JSON.stringify(status))
        return fromResult(result)
      }),
  }
}

/** Google's XOAUTH2: `user=<u>\x01auth=Bearer <t>\x01\x01`; an error challenge is answered with an empty response. */
export function xoauth2Mechanism(auth: Authenticator, options: OAuthOptions = {}): SaslMechanism {
  return {
    name: 'XOAUTH2',
    requiresTls: true,
    channelBinding: false,
    verifies: ['token'],
    start: (ctx) =>
      conversation(async function* (initial, signal) {
        const message = text(initial ?? (yield EMPTY)) ?? ''
        const pairs = message.split('\x01')
        const user = pairs[0]?.startsWith('user=') ? pairs[0].slice(5) : ''
        const token = BEARER.exec(pairs[1] ?? '')?.[1]
        if (!user || !token || pairs.length !== 4 || pairs[2] !== '' || pairs[3] !== '') {
          return fromResult(auth.fail(ctx, user, 'XOAUTH2', 'malformed'))
        }
        const result = await auth.token(ctx, 'XOAUTH2', token, user, signal())
        if (result.ok || result.reason === 'temporary' || result.reason === 'too-many-attempts')
          return fromResult(result)
        yield utf8(
          JSON.stringify({ status: '401', schemes: 'bearer', ...(options.scope ? { scope: options.scope } : {}) }),
        )
        return fromResult(result)
      }),
  }
}

/**
 * RFC 2195 CRAM-MD5: a `<random.time@host>` challenge, answered `user SP hex(HMAC-MD5)`. Needs CRAM-MD5 contexts in the
 * directory (`auth.ini [main] cram_md5`), so it is off unless listed (06 M16).
 */
export function cramMd5Mechanism(auth: Authenticator, now: () => number = Date.now): SaslMechanism {
  return {
    name: 'CRAM-MD5',
    requiresTls: false,
    channelBinding: false,
    verifies: ['password'],
    start: (ctx) =>
      conversation(async function* (initial, signal) {
        if (initial?.length) return fromResult(auth.fail(ctx, '', 'CRAM-MD5', 'malformed'))
        const challenge = utf8(`<${randomBytes(16).toString('hex')}.${now()}@${ctx.host}>`)
        const response = text(yield challenge) ?? ''
        const space = response.lastIndexOf(' ')
        const username = response.slice(0, space)
        const digest = response.slice(space + 1)
        if (space < 1 || !/^[0-9a-fA-F]{32}$/.test(digest))
          return fromResult(auth.fail(ctx, username, 'CRAM-MD5', 'malformed'))
        return fromResult(await auth.cramMd5(ctx, username, challenge, digest, signal()))
      }),
  }
}

/** RFC 4422 Appendix A EXTERNAL: the TLS client certificate authenticates; the response is an optional authzid. */
export function externalMechanism(auth: Authenticator): SaslMechanism {
  return {
    name: 'EXTERNAL',
    requiresTls: true,
    channelBinding: false,
    verifies: ['certificate'],
    start: (ctx) =>
      conversation(async function* (initial, signal) {
        const authzid = text(initial ?? (yield EMPTY))
        if (authzid === null) return fromResult(auth.fail(ctx, '', 'EXTERNAL', 'malformed'))
        return fromResult(await auth.certificate(ctx, authzid || null, signal()))
      }),
  }
}
