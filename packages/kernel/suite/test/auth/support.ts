import assert from 'node:assert/strict'
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import {
  Authenticator,
  type AuthenticatorOptions,
  type AuthThrottle,
  type Principal,
  migrate,
  openSqliteDb,
  type SaslContext,
  type SaslExchange,
  type SaslStep,
  type SqlDb,
  SqlDirectory,
} from '#auth'
import { type AccountId, createLogger, type DomainName, type LogRecord, type TlsInfo } from 'haraka/core'

export function testLog() {
  const records: LogRecord[] = []
  const log = createLogger(
    { sinks: [{ format: 'json', write: (r) => records.push(r) }], level: 'debug' },
    { scope: 'boot' },
  )
  return { log, records }
}

export interface Fixture {
  db: SqlDb
  dir: SqlDirectory
  alice: Principal
  bob: Principal
  close(): Promise<void>
}

/** A SQLite :memory: directory with example.com, alice (password `pencil`) and a disabled bob (`builder1`). */
export async function fixture(options: { now?: () => number } = {}): Promise<Fixture> {
  const db = openSqliteDb(':memory:')
  await migrate(db)
  const dir = new SqlDirectory({ db, scrypt: { ln: 4, r: 8, p: 1 }, scramIterations: 4096, ...options })
  await dir.admin.upsertDomain({ name: 'example.com' as DomainName, tenant: null, kind: 'local' })
  const alice = await dir.admin.upsertPrincipal({
    kind: 'individual',
    name: 'alice',
    tenant: null,
    account: null,
    emails: ['alice@example.com'],
    disabled: false,
  })
  await dir.admin.setPassword(alice.id, 'pencil')
  const bob = await dir.admin.upsertPrincipal({
    kind: 'individual',
    name: 'bob',
    tenant: null,
    account: null,
    emails: ['bob@example.com'],
    disabled: true,
  })
  await dir.admin.setPassword(bob.id, 'builder1')
  return { db, dir, alice, bob, close: () => db.close() }
}

/** A throttle that records what it is told, blocks the listed IPs or usernames, and locks the `locked` usernames. */
export function recordingThrottle(blocked: Set<string> = new Set(), locked: Set<string> = new Set()) {
  const failures: { ip: string; username: string; reason: string; protocol: string }[] = []
  const successes: { ip: string; username: string }[] = []
  const throttle: AuthThrottle = {
    async check(ip, username) {
      if (blocked.has(ip) || blocked.has(username)) return { blocked: true, retryAfterMs: 1000 }
      return locked.has(username) ? { blocked: false, locked: true } : { blocked: false }
    },
    record: (e) => failures.push(e),
    success: (e) => successes.push(e),
  }
  return { throttle, failures, successes, blocked, locked }
}

export function authenticator(dir: SqlDirectory, extra: Partial<AuthenticatorOptions> = {}) {
  const { log, records } = testLog()
  const t = recordingThrottle()
  return { auth: new Authenticator({ directory: dir, log, throttle: t.throttle, ...extra }), records, ...t }
}

export function tlsInfo(version = 'TLSv1.3', exporter = Buffer.alloc(32, 7)): TlsInfo {
  return {
    version,
    cipher: 'TLS_AES_128_GCM_SHA256',
    group: null,
    sni: 'mail.example.com',
    alpn: null,
    verified: false,
    verifyError: null,
    peer: null,
    exportChannelBinding: () => exporter,
  }
}

export const ctx = (over: Partial<SaslContext> = {}): SaslContext => ({
  protocol: 'imap',
  remoteIp: '192.0.2.1',
  tls: tlsInfo(),
  service: 'imap',
  host: 'mail.example.com',
  sessionId: 'S1',
  ...over,
})

const enc = (s: string) => new TextEncoder().encode(s)
const dec = (b: Uint8Array | undefined) => new TextDecoder().decode(b ?? new Uint8Array())

/** Drives an exchange with the given responses; returns every step. */
export async function drive(
  exchange: SaslExchange,
  initial: string | null,
  responses: string[] = [],
): Promise<SaslStep[]> {
  const steps: SaslStep[] = []
  let step = await exchange.step(initial === null ? null : enc(initial))
  steps.push(step)
  for (const r of responses) {
    if (step.type !== 'challenge') break
    step = await exchange.step(enc(r))
    steps.push(step)
  }
  return steps
}

export const text = dec

/** RFC 5802 client side, written from the RFC for the tests. */
export function scramClient(username: string, password: string, gs2 = 'n,,', binding: Uint8Array = new Uint8Array()) {
  const nonce = randomBytes(12).toString('base64')
  const bare = `n=${username.replace(/=/g, '=3D').replace(/,/g, '=2C')},r=${nonce}`
  return {
    first: `${gs2}${bare}`,
    final(serverFirst: string, tamper?: { nonce?: string; binding?: Buffer; proof?: Buffer }) {
      const attrs = Object.fromEntries(serverFirst.split(',').map((kv) => [kv[0], kv.slice(2)]))
      const salted = pbkdf2Sync(password, Buffer.from(attrs.s as string, 'base64'), Number(attrs.i), 32, 'sha256')
      const clientKey = createHmac('sha256', salted).update('Client Key').digest()
      const storedKey = createHash('sha256').update(clientKey).digest()
      const c = (tamper?.binding ?? Buffer.concat([Buffer.from(gs2), binding])).toString('base64')
      const withoutProof = `c=${c},r=${tamper?.nonce ?? attrs.r}`
      const authMessage = `${bare},${serverFirst},${withoutProof}`
      const signature = createHmac('sha256', storedKey).update(authMessage).digest()
      const proof = Buffer.from(clientKey.map((b, i) => b ^ (signature[i] as number)))
      const serverKey = createHmac('sha256', salted).update('Server Key').digest()
      const expected = createHmac('sha256', serverKey).update(authMessage).digest('base64')
      return { message: `${withoutProof},p=${(tamper?.proof ?? proof).toString('base64')}`, expected: `v=${expected}` }
    },
  }
}

/** `target` with some members replaced; methods stay bound to the real object (its private fields need that). */
export function view<T extends object>(target: T, overrides: Record<string, unknown>): T {
  return new Proxy(target, {
    get(t, p) {
      if (typeof p === 'string' && Object.hasOwn(overrides, p)) return overrides[p]
      const v = Reflect.get(t, p, t)
      return typeof v === 'function' ? v.bind(t) : v
    },
  })
}

/** `principalByAccount` on a SQL directory: the owner of an account, and null for an unowned one. */
export async function principalByAccountChecks(dir: SqlDirectory): Promise<void> {
  const base = { tenant: null, account: null, emails: [], disabled: false } as const
  const owner = await dir.admin.upsertPrincipal({ ...base, kind: 'individual', name: 'account-owner' })
  await dir.admin.upsertPrincipal({ ...base, kind: 'group', name: 'account-less', members: [owner.id] })
  assert.ok(owner.account)
  assert.deepEqual(await dir.principalByAccount(owner.account), await dir.principal(owner.id))
  assert.equal(await dir.principalByAccount('no-such-account' as AccountId), null)
}
