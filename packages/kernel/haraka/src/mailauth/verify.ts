import { Readable } from 'node:stream'
import type { Cancellable, DnsResolver, MessageBody } from '#core'
import { arc, type ARCResult, type DKIMVerifyResult, type DMARCResult, dkimVerify, type SPFResult, spf } from 'mailauth'
import { evaluateDmarc } from 'mailauth/lib/dmarc'
import { mailauthResolver } from './resolver.ts'

/** The SMTP facts SPF evaluates (RFC 7208 §2). */
export interface SpfInput {
  readonly ip: string
  readonly helo: string | null
  /** MAIL FROM; empty for the null sender (then SPF checks postmaster@helo, RFC 7208 §2.4). */
  readonly sender: string
  /** This host's name, for the Received-SPF header and the authserv-id. */
  readonly me: string
}

export interface VerifyOptions {
  readonly dns: DnsResolver
  readonly signal?: Cancellable
  /** Follow the RFCs exactly instead of mailauth's lenient defaults. */
  readonly strict: boolean
  readonly minBitLength: number
}

export interface DmarcOutcome {
  readonly result: DMARCResult | false
  /** Why DMARC could not be evaluated, when `result` is false (RFC 9989 §5.3.1). */
  readonly reason: string | null
}

/**
 * One transaction's verifications, each run once however many checks ask: DMARC needs the SPF and DKIM results, and
 * the Authentication-Results writer needs all of them. Keyed by the transaction object, so it ends with it.
 */
export interface Verifications {
  spf?: Promise<SPFResult>
  dkim?: Promise<DKIMVerifyResult>
  arc?: Promise<ARCResult>
  dmarc?: Promise<DmarcOutcome>
}

const memo = new WeakMap<object, Verifications>()

export const verificationsOf = (txn: object): Verifications => {
  let v = memo.get(txn)
  if (!v) {
    v = {}
    memo.set(txn, v)
  }
  return v
}

/** RFC 7208 §4.6.4 recommends a 20 s elapsed-time limit on SPF evaluation so slow DNS chains cannot tie up a worker. */
export const DEFAULT_SPF_TIMEOUT_MS = 20_000

const hasNonAsciiLocalPart = (address: string): boolean =>
  /\P{ASCII}/u.test(address.slice(0, Math.max(address.lastIndexOf('@'), 0)))

export function verifySpf(txn: object, input: SpfInput, opts: VerifyOptions): Promise<SPFResult> {
  const v = verificationsOf(txn)
  const sender = input.sender || `postmaster@${input.helo ?? input.ip}`
  v.spf ??= spf({
    ip: input.ip,
    ...(input.helo && { helo: input.helo }),
    sender,
    mta: input.me,
    resolver: mailauthResolver(opts.dns, opts.signal),
    // only strict mode skips the terms with %{s} and %{l} for a non-ASCII local part (RFC 8616 §4)
    strict: opts.strict || hasNonAsciiLocalPart(sender),
    maxElapsedTime: DEFAULT_SPF_TIMEOUT_MS,
  })
  return v.spf
}

export function verifyDkim(txn: object, body: MessageBody, opts: VerifyOptions): Promise<DKIMVerifyResult> {
  const v = verificationsOf(txn)
  // the bytes as received: headers added here since (Received, Authentication-Results) are never signed ones
  v.dkim ??= dkimVerify(Readable.fromWeb(body.stream({ edited: false }) as never), {
    resolver: mailauthResolver(opts.dns, opts.signal),
    strict: opts.strict,
    minBitLength: opts.minBitLength,
  })
  return v.dkim
}

export function verifyArc(txn: object, body: MessageBody, ip: string, opts: VerifyOptions): Promise<ARCResult> {
  const v = verificationsOf(txn)
  v.arc ??= verifyDkim(txn, body, opts).then((dkim) =>
    arc(dkim.arc as Parameters<typeof arc>[0], {
      resolver: mailauthResolver(opts.dns, opts.signal),
      strict: opts.strict,
      minBitLength: opts.minBitLength,
      ip,
    }),
  )
  return v.arc
}

/**
 * DMARC (RFC 9989) over the SPF and DKIM results, with mailauth's DNS Tree Walk for the policy record and the
 * Organizational Domains. ARC is passed along for its result only; it never overrides a DMARC fail here. A null
 * `spfInput` (SPF not evaluated for this client) leaves DKIM as the only identifier.
 */
export function verifyDmarc(
  txn: object,
  body: MessageBody,
  spfInput: SpfInput | null,
  opts: VerifyOptions,
): Promise<DmarcOutcome> {
  const v = verificationsOf(txn)
  v.dmarc ??= (async () => {
    const [dkim, spfResult] = await Promise.all([
      verifyDkim(txn, body, opts),
      spfInput === null ? null : verifySpf(txn, spfInput, opts),
    ])
    const r = await evaluateDmarc({
      headerFrom: dkim.headerFrom,
      fromFields: dkim.fromFields,
      fromSyntax: dkim.fromSyntax,
      spfDomains: spfResult?.status.result === 'pass' && spfResult.domain ? [spfResult.domain] : [],
      dkimDomains: dkim.results
        .filter((r) => r.status.result === 'pass' && r.signingDomain)
        .map((r) => ({
          ...(r.id && { id: r.id }),
          domain: r.signingDomain as string,
          aligned: r.status.aligned,
          underSized: r.status.underSized,
        })),
      resolver: mailauthResolver(opts.dns, opts.signal),
      strict: opts.strict,
    })
    return { result: r.response, reason: r.reason ?? null }
  })()
  return v.dmarc
}
