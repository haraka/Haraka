import type { KeyObject } from 'node:crypto'
import { Readable } from 'node:stream'
import type { Cancellable, DnsResolver, Logger } from '#core'
import { type Infer, schema } from '@haraka/config/schema'
import { deliveryLogContext } from '#queue'
import type { QueueItem } from '#queue'
import { authenticate, type ARCResult, type AuthenticateResult, type SPFResult, sealMessage } from 'mailauth'
import { mailauthResolver } from './resolver.ts'

/** `arc.ini [seal]`: what this server forwards gets an ARC set (RFC 8617). */
export const arcSealShape = {
  /** Off: forwarded mail goes out as it came (the `arc` check still verifies). */
  enabled: 'bool=true',
  /**
   * The signing domain (`d=`); its first DKIM key seals (a `dkimKeyStoreRef` service, else dkim_sign.ini `keys_dir`;
   * for relayed mail, else haraka-plugin-dkim's `dkim/<domain>/private` and `selector`).
   */
  domain: 'string?',
  /** The authserv-id of the ARC-Authentication-Results; `config/me` when unset. */
  authserv_id: 'host?',
  /** Gives up after this long (the DNS of a slow sender domain); the message goes on unsealed. */
  timeout: 'duration=20s',
  /**
   * With `arc` in config/plugins: seal relayed SMTP transactions at `data_post`, as haraka-plugin-arc's `seal_relayed`.
   * A plugin decides per transaction with the v3 note `arc_seal` (true: seal, also mail that is not relayed; false: never).
   */
  relayed: 'bool=true',
} as const

export type ArcSealConfig = Infer<typeof arcSealShape>

/** The schema of `arc.ini` as the deliver service reads it: the `arc` check's own keys are ignored here. */
export const arcSealConfig = schema({ seal: arcSealShape })

/** A key an ARC set is signed with: one of the domain's DKIM keys, published at `<selector>._domainkey.<domain>`. */
export interface ArcKey {
  readonly selector: string
  readonly privateKey: KeyObject | string
}

export interface ArcSealerOptions {
  readonly domain: string
  /** The domain's keys in signing order (`DkimKeyStore.keys`); the first one seals. */
  readonly keys: (domain: string, signal?: Cancellable) => Promise<readonly ArcKey[]>
  readonly dns: DnsResolver
  /** The authserv-id of the ARC-Authentication-Results. */
  readonly me: string
  readonly log: Logger
  readonly timeoutMs?: number
}

/** What delivery forwards: the item (arrival IP, envelope sender before SRS, log ids) and the body as it goes out. */
export interface ArcSealInput {
  readonly item: QueueItem
  readonly body: ReadableStream<Uint8Array>
  readonly signal?: Cancellable
}

/** Where a message came from, for the checks its ARC set records. */
export interface ArcOrigin {
  readonly ip: string | null
  readonly helo: string | null
  /** The envelope sender as it arrived (before SRS). */
  readonly sender: string
  readonly log: Logger
}

/** Seals one changed copy of a message (`ArcSealer.changed`): the ARC header block, or null. */
export type ChangedSealer = (body: ReadableStream<Uint8Array>) => Promise<string | null>

/**
 * The ARC set for the top of the body (`ARC-Seal`, `ARC-Message-Signature`, `ARC-Authentication-Results`, CRLF lines),
 * or null when nothing was sealed, which is logged. A failure never reaches the forward: ARC is information for the
 * next receiver, not a verdict.
 */
export type ArcSealer = ((input: ArcSealInput) => Promise<string | null>) & {
  /** As the call, for a message that is no queue item yet (a relayed SMTP transaction at `data_post`). */
  message(input: {
    readonly origin: ArcOrigin
    readonly body: ReadableStream<Uint8Array>
    readonly signal?: Cancellable
  }): Promise<string | null>
  /**
   * For a message changed after it arrived (a mailing list's Subject prefix, From rewrite and per-member headers): the
   * checks run once on `received`, so the ARC-Authentication-Results record what arrived, and each copy the returned
   * function seals is signed as it goes out. Null when nothing can be sealed, which is logged.
   */
  changed(input: {
    readonly item: QueueItem
    readonly received: ReadableStream<Uint8Array>
    readonly signal?: Cancellable
  }): Promise<ChangedSealer | null>
}

export const DEFAULT_SEAL_TIMEOUT_MS = 20_000

// Top to bottom, as they must appear in the message.
const ARC_HEADERS = ['ARC-Seal', 'ARC-Message-Signature', 'ARC-Authentication-Results']

const pemOf = (key: ArcKey['privateKey']): string =>
  typeof key === 'string' ? (key as string) : (key.export({ type: 'pkcs8', format: 'pem' }) as string)

/** "Name: value" fields of a CRLF header block, folding kept in the value. */
export function headerFields(block: string): { name: string; value: string }[] {
  return block
    .split(/\r\n(?![ \t])/)
    .filter((raw) => raw.includes(':'))
    .map((raw) => {
      const colon = raw.indexOf(':')
      return { name: raw.slice(0, colon).trim(), value: raw.slice(colon + 1).trimStart() }
    })
}

/** A tag of an ARC header value; a created set always carries the tags asked for (`i`, `cv`). */
const tag = (value: string, name: string): string =>
  (new RegExp(`(?:^|;)\\s*${name}=([^;\\s]+)`).exec(value) as RegExpExecArray)[1] as string

// `authenticate()` always runs SPF and the ARC check: the sealer sets neither `disableSpf` nor `disableArc`, so
// their results are never `false` here.
const spfOf = (result: AuthenticateResult): SPFResult => result.spf as SPFResult
const arcOf = (result: AuthenticateResult): ARCResult => result.arc as ARCResult

/** Why mailauth built no set: its own errors, else the chain status. */
function noSet(result: AuthenticateResult): string {
  const errors = arcOf(result).sealErrors?.map((e) => e.err.message)
  return errors?.length ? errors.join('; ') : `ARC chain ${arcOf(result).status.result}`
}

function summary(result: AuthenticateResult): string {
  const dkim = result.dkim.results.map((r) => r.status.result)
  return [
    `spf=${spfOf(result).status.result}`,
    `dkim=${dkim.length ? dkim.join(',') : 'none'}`,
    `dmarc=${result.dmarc ? result.dmarc.status.result : 'none'}`,
    `arc=${arcOf(result).status.result}`,
  ].join(' ')
}

/**
 * The native port of haraka-plugin-arc (MIT, Matt Sergeant): mailauth verifies the message as it goes out (SPF for the
 * arrival IP and the envelope sender, DKIM, DMARC, an existing ARC chain) and builds the new set over the body.
 */
export function createArcSealer(o: ArcSealerOptions): ArcSealer {
  const domain = o.domain.toLowerCase()
  const timeoutMs = o.timeoutMs ?? DEFAULT_SEAL_TIMEOUT_MS

  const originOf = (item: QueueItem): ArcOrigin => ({
    ip: item.origin.remoteIp,
    helo: null,
    sender: item.mailFrom.address,
    log: o.log.child({ ...deliveryLogContext(item), origin: 'arc' }),
  })

  /** `stop` aborts with the timeout: the DNS of a check given up on is not left running. */
  async function prepare({ ip, helo, sender, log }: ArcOrigin, signal: Cancellable, stop: AbortController) {
    let key: ArcKey | undefined
    try {
      key = (await o.keys(domain, signal))[0]
    } catch (err) {
      log.warn(`not sealed: the DKIM keys of ${domain} could not be read`, err as Error)
      return null
    }
    if (!key) {
      log.warn(`not sealed: no DKIM key for ${domain}`)
      return null
    }
    const seal = { signingDomain: domain, selector: key.selector, privateKey: pemOf(key.privateKey) }
    const options = {
      ip: ip ?? undefined,
      ...(helo && { helo }),
      sender,
      mta: o.me,
      resolver: mailauthResolver(o.dns, signal ? AbortSignal.any([signal, stop.signal]) : stop.signal),
      // BIMI fetches logos over HTTPS and is no part of an ARC set
      disableBimi: true,
    }
    return { log, seal, options }
  }

  async function checked(
    log: Logger,
    verify: Promise<AuthenticateResult>,
    stop: AbortController,
  ): Promise<AuthenticateResult | null> {
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        verify,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`timed out after ${timeoutMs} ms`)
            stop.abort(err)
            reject(err)
          }, timeoutMs)
        }),
      ])
    } catch (err) {
      log.warn('not sealed', err as Error)
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  function block(log: Logger, result: AuthenticateResult, headers: string): string | null {
    const fields = headerFields(headers)
    const arc = ARC_HEADERS.map((name) => fields.find((f) => f.name.toLowerCase() === name.toLowerCase()))
    if (arc.some((f) => f === undefined)) {
      log.info(`not sealed: ${noSet(result)}`)
      return null
    }
    // A non-ASCII value (an SMTPUTF8 sender in the AAR) would go out as raw UTF-8 in a header field
    if (arc.some((f) => /[\u0080-\uffff]/.test((f as { value: string }).value))) {
      log.info('not sealed: non-ASCII text in the ARC headers')
      return null
    }
    const set = arc as { name: string; value: string }[]
    const seal = set[0] as { value: string }
    log.info(`sealed i=${tag(seal.value, 'i')} cv=${tag(seal.value, 'cv')} d=${domain} (${summary(result)})`)
    return `${set.map((f) => `${f.name}: ${f.value}`).join('\r\n')}\r\n`
  }

  const message = async ({ origin, body, signal }: Parameters<ArcSealer['message']>[0]): Promise<string | null> => {
    const stop = new AbortController()
    const p = await prepare(origin, signal, stop)
    if (!p) return null
    const verify = authenticate(Readable.fromWeb(body as never), { ...p.options, seal: p.seal })
    const result = await checked(p.log, verify, stop)
    return result && block(p.log, result, result.headers)
  }
  const sealer = ({ item, body, signal }: ArcSealInput) =>
    message({ origin: originOf(item), body, ...(signal && { signal }) })
  return Object.assign(sealer, {
    message,
    async changed({ item, received, signal }: Parameters<ArcSealer['changed']>[0]): Promise<ChangedSealer | null> {
      const stop = new AbortController()
      const p = await prepare(originOf(item), signal, stop)
      if (!p) return null
      const result = await checked(p.log, authenticate(Readable.fromWeb(received as never), p.options), stop)
      if (!result) return null
      const arc = arcOf(result)
      return async (body) => {
        const headers = await sealMessage(Readable.fromWeb(body as never), {
          ...p.seal,
          authResults: arc.authResults as string,
          cv: arc.status.result,
        })
        return block(p.log, result, headers.toString())
      }
    },
  })
}
