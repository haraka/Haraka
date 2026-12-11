import { parseEnvid, parseNotify, parseOrcpt, parseRet, decodeXtext } from './dsn.ts'
import type { AdvertiseSession, ExtensionRegistry, ParamRule, SmtpExtension, SmtpLimits } from './extensions.ts'

export function createExtensionRegistry(extensions: readonly SmtpExtension[] = []): ExtensionRegistry {
  const byName = new Map<string, SmtpExtension>()
  const registry: ExtensionRegistry = {
    register(ext) {
      byName.set(ext.name.toUpperCase(), ext)
    },
    get: (name) => byName.get(name.toUpperCase()),
    list: () => [...byName.values()],
  }
  for (const ext of extensions) registry.register(ext)
  return registry
}

const rule = (name: string, on: 'MAIL' | 'RCPT', validate: ParamRule['validate']): ParamRule => ({ name, on, validate })
const flagOnly = (name: string) => (value: string | true) => (value === true ? null : `${name} takes no value`)
const always = () => ''

export const pipelining: SmtpExtension = { name: 'PIPELINING', advertise: always, framing: 'pipelining' }
export const enhancedStatusCodes: SmtpExtension = { name: 'ENHANCEDSTATUSCODES', advertise: always }
export const chunking: SmtpExtension = { name: 'CHUNKING', advertise: always, commands: ['BDAT'], framing: 'bdat' }
/** BODY=BINARYMIME is validated by `8BITMIME`'s rule; the engine also requires BINARYMIME to be advertised. */
export const binaryMime: SmtpExtension = { name: 'BINARYMIME', advertise: always }

export const eightBitMime: SmtpExtension = {
  name: '8BITMIME',
  advertise: always,
  params: [
    rule('BODY', 'MAIL', (v) =>
      v !== true && ['7BIT', '8BITMIME', 'BINARYMIME'].includes(v.toUpperCase()) ? null : 'Unknown BODY type',
    ),
  ],
}

export const smtpUtf8: SmtpExtension = {
  name: 'SMTPUTF8',
  advertise: always,
  params: [rule('SMTPUTF8', 'MAIL', flagOnly('SMTPUTF8'))],
}

/** RFC 1870: `max` 0 advertises SIZE without a limit. */
export function size(max: number): SmtpExtension {
  return {
    name: 'SIZE',
    advertise: () => (max > 0 ? String(max) : ''),
    params: [rule('SIZE', 'MAIL', (v) => (v !== true && /^\d{1,20}$/.test(v) ? null : 'Invalid SIZE value'))],
  }
}

/** Offered only before TLS. */
export const starttls: SmtpExtension = {
  name: 'STARTTLS',
  advertise: (session: AdvertiseSession) => (session.tls ? null : ''),
  commands: ['STARTTLS'],
}

/** `mechanisms(session)` lists what to offer now (e.g. none before TLS); an empty list hides AUTH. */
export function auth(mechanisms: (session: AdvertiseSession) => readonly string[]): SmtpExtension {
  return {
    name: 'AUTH',
    advertise: (session) => {
      const list = mechanisms(session)
      return list.length ? list.join(' ') : null
    },
    commands: ['AUTH'],
    params: [rule('AUTH', 'MAIL', (v) => (v !== true && (v === '<>' || decodeXtext(v)) ? null : 'Invalid AUTH value'))],
  }
}

const check = (ok: unknown, text: string) => (ok === null ? text : null)

export const dsn: SmtpExtension = {
  name: 'DSN',
  advertise: always,
  params: [
    rule('RET', 'MAIL', (v) => check(parseRet(v), 'RET must be FULL or HDRS')),
    rule('ENVID', 'MAIL', (v) => check(parseEnvid(v), 'Invalid ENVID')),
    rule('NOTIFY', 'RCPT', (v) => check(parseNotify(v), 'Invalid NOTIFY')),
    rule('ORCPT', 'RCPT', (v) => check(parseOrcpt(v), 'Invalid ORCPT')),
  ],
}

/** RFC 8689: offered only over TLS. */
export const requireTls: SmtpExtension = {
  name: 'REQUIRETLS',
  advertise: (session) => (session.tls ? '' : null),
  params: [rule('REQUIRETLS', 'MAIL', flagOnly('REQUIRETLS'))],
}

/** RFC 9422. */
export function limits(values: SmtpLimits): SmtpExtension {
  const text = Object.entries(values)
    .filter(([, n]) => n !== undefined)
    .map(([k, n]) => `${k}=${n}`)
    .join(' ')
  return { name: 'LIMITS', advertise: () => (text === '' ? null : text) }
}

/** RFC 2852: `minSeconds` is the advertised minimum BY time. */
export function deliverBy(minSeconds: number): SmtpExtension {
  return {
    name: 'DELIVERBY',
    advertise: () => (minSeconds > 0 ? String(minSeconds) : ''),
    params: [rule('BY', 'MAIL', (v) => (v !== true && /^-?\d{1,9};[NR]T?$/i.test(v) ? null : 'Invalid BY value'))],
  }
}

/** RFC 6710. */
export const mtPriority: SmtpExtension = {
  name: 'MT-PRIORITY',
  advertise: always,
  params: [rule('MT-PRIORITY', 'MAIL', (v) => (v !== true && /^[+-]?[0-9]$/.test(v) ? null : 'Invalid MT-PRIORITY'))],
}

/** The EHLO keywords for a session, in registry order (the `capabilities` hook's starting value). */
export function advertise(registry: ExtensionRegistry, session: AdvertiseSession): string[] {
  const lines: string[] = []
  for (const ext of registry.list()) {
    const value = ext.advertise(session)
    if (value !== null) lines.push(value === '' ? ext.name : `${ext.name} ${value}`)
  }
  return lines
}
