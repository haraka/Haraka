import type { Cancellable, DnsResolver, EsmtpParams, Logger, Reply, TlsaRecord } from '#core'
import type {
  DeliveryReport,
  MxHost,
  OutboundTransport,
  QueueItem,
  QueueRecipient,
  RecipientOutcome,
  TlsAttempt,
  TlsFailureType,
  TlsPolicy,
} from '#queue'
import { mailParams, planTls, rcptParams, recipientDsn, type TlsStep, type Unsendable } from '@haraka/smtp'
import type { TlsOptions } from '#wire'
import { downgradeAddress, isUtf8 } from './address.ts'
import { BodySource, downgradeHead, hasUtf8Headers } from './downgrade.ts'
import { daneLookup, matchTlsa, usable } from './dane.ts'
import { type ClientTimeouts, localReply, SmtpClient, SmtpFailure } from './client.ts'
import { type Dialer, socketDialer } from './dial.ts'
import { type AddressPreference, type HostAddresses, isSelfAddress, resolveHost } from './mx.ts'
import { hostPolicy, type TlsHostLists } from './tls-policy.ts'
import type { ConnectionPool } from './pool.ts'

export interface SmtpTransportOptions {
  readonly name: string
  readonly mode: 'smtp' | 'lmtp'
  readonly helo: string
  readonly dns: DnsResolver
  readonly pool: ConnectionPool
  readonly dialer?: Dialer
  readonly preference?: AddressPreference
  /**
   * Deliver to an MX on this host (off: an MX there is a misconfiguration or a loop, and the MX hosts not preferred
   * over it are skipped).
   */
  readonly localMxOk?: boolean
  /** This host's addresses (default: loopback, link-local and the interface addresses). */
  readonly isSelf?: (ip: string) => boolean
  /** MX hosts looked up and addresses tried per attempt; 0 or unset: no limit (`outbound.ini mx_address_limit`). */
  readonly mxAddressLimit?: number
  readonly timeouts: ClientTimeouts & { readonly connectMs: number }
  /** Extra trusted CAs for certificate checks; the system roots are used when unset. */
  readonly ca?: readonly (string | Uint8Array)[]
  readonly now?: () => number
  /**
   * A DNS service whose `authenticated` is a validating resolver's AD bit (`stubResolver`): turns on DANE (RFC 7672)
   * for MX hosts with secure TLSA records.
   */
  readonly dane?: DnsResolver
  /** Hosts spoken to with implicit TLS (RFC 8314, a relay on 465) instead of STARTTLS. */
  readonly implicitTls?: (host: MxHost) => boolean
  /** Sent when an MX asks for a client certificate (v3 tls.ini `[outbound] key`, `cert`). */
  readonly clientCert?: TlsOptions['clientCert']
  /** TLS host lists by MX name or address (outbound.ini `[tls] verify_hosts`, `no_tls_hosts`), read per attempt. */
  readonly tlsHosts?: () => TlsHostLists
  /** Traffic shaping, when on: an egress source's EHLO name, its connection rate, transactions per connection. */
  readonly egress?: () => EgressShaping | null
}

/** What the transport asks of traffic shaping (`TrafficShaper`) for the item being delivered. */
export interface EgressShaping {
  /** The EHLO name of the source with this local address. */
  ehlo(localAddress: string | undefined): string | undefined
  /** Resolves when the item's path may open one more connection. */
  connect(item: QueueItem, signal?: Cancellable): Promise<void>
  maxMessages(item: QueueItem): number | undefined
}

/** A recipient's outcome with the host that gave the reply, for a DSN's Remote-MTA. */
export type HostOutcome = RecipientOutcome & { readonly host?: string }

/** What the SMTP transport adds to `OutboundTransport.deliver`'s result. */
export interface SmtpDeliveryResult {
  readonly results: readonly HostOutcome[]
  readonly report: DeliveryReport | null
  /** One per TLS session tried this attempt, for TLS-RPT (RFC 8460). */
  readonly tlsAttempts: readonly TlsAttempt[]
  /** The host that took the message offered DSN, so it reports success itself (RFC 3461 §5.2.2). */
  readonly peerDsn: boolean
  /** The TLSA records DANE applied, by MX host, for TLS-RPT `tlsa` policies. */
  readonly tlsa?: ReadonlyMap<string, readonly TlsaRecord[]>
}

const NO_TLS: TlsPolicy = { mode: 'none', requireTls: false, source: 'none', fallbackToCleartext: true }
const NO_CERTS = { name: 'none', lookup: () => Promise.resolve(null) }
const ok = (r: Reply) => r.code >= 200 && r.code < 300

/** What a peer without SMTPUTF8 is sent of `item`: RFC 6531 §3.7, the message as far as it can be written in ASCII. */
interface Downgraded {
  readonly from: string
  readonly sendable: readonly QueueRecipient[]
  readonly wire: ReadonlyMap<QueueRecipient, string>
  readonly refused: readonly (readonly [QueueRecipient, Reply])[]
  /** The header block rewritten in ASCII; unset when it needed no change. */
  readonly head?: Buffer
  readonly sizeChange: number
}

function downgrade(item: QueueItem, rcpts: readonly QueueRecipient[], head: Buffer | null): Downgraded {
  const refuse = (what: string) =>
    localReply(554, '5.6.7', `${what} needs SMTPUTF8 (RFC 6531) and the peer does not offer it`)
  const sender = downgradeAddress(item.mailFrom.address)
  if (sender === null) {
    const reply = refuse(`the sender <${item.mailFrom.address}>`)
    return { from: '', sendable: [], wire: new Map(), refused: rcpts.map((r) => [r, reply] as const), sizeChange: 0 }
  }
  const wire = new Map<QueueRecipient, string>()
  const refused: (readonly [QueueRecipient, Reply])[] = []
  let sendable: QueueRecipient[] = []
  for (const r of rcpts) {
    const ascii = downgradeAddress(r.address.address)
    if (ascii === null) refused.push([r, refuse(`the recipient <${r.address.address}>`)])
    else {
      wire.set(r, ascii)
      sendable.push(r)
    }
  }
  const result = head && sendable.length > 0 ? downgradeHead(head) : null
  if (result && 'refused' in result) {
    const reply = refuse(`the message (${result.refused})`)
    for (const r of sendable) refused.push([r, reply])
    sendable = []
  }
  const rewritten = result && 'head' in result && head && !result.head.equals(head) ? result.head : undefined
  return {
    from: sender,
    sendable,
    wire,
    refused,
    ...(rewritten && { head: rewritten }),
    sizeChange: rewritten && head ? rewritten.length - head.length : 0,
  }
}

/** `planTls`'s steps, with the DANE failure types (RFC 8460) next to its own. */
type Step = TlsStep | { readonly step: 'fail'; readonly report: TlsFailureType }

const tlsFailureReply = (report: TlsFailureType, policy: TlsPolicy): Reply =>
  policy.requireTls && report === 'validation-failure'
    ? localReply(550, '5.7.30', 'REQUIRETLS: the server does not offer REQUIRETLS')
    : localReply(451, '4.7.10', `TLS policy ${policy.mode} not met: ${report}`)

/**
 * The SMTP (and LMTP) transport: tries each MX in order and each of its addresses, applying the per-message TLS
 * policy on every connection. Connection failures move to the next address; a transaction's replies are final for
 * this attempt. Connections go back to the pool after RSET.
 */
export class SmtpTransport implements OutboundTransport {
  readonly name: string
  readonly #o: SmtpTransportOptions
  readonly #dial: Dialer

  constructor(opts: SmtpTransportOptions) {
    this.name = opts.name
    this.#o = opts
    this.#dial = opts.dialer ?? socketDialer
  }

  async deliver(
    item: QueueItem,
    mx: readonly MxHost[],
    tls: TlsPolicy | null,
    body: ReadableStream<Uint8Array>,
    log: Logger,
    signal?: Cancellable,
  ): Promise<SmtpDeliveryResult> {
    const policy = tls ?? NO_TLS
    const source = new BodySource(body)
    const attempts: TlsAttempt[] = []
    const tlsa = new Map<string, readonly TlsaRecord[]>()
    const dane = this.#o.dane && policy.source !== 'tls-required:no' ? this.#o.dane : null
    // RFC 7672 §2.2.1: DANE needs a validated MX RRset (for an implicit MX, a validated NODATA)
    const mxSecure =
      dane !== null && mx.some((h) => h.fromDns)
        ? await dane.resolve(item.destination.domain, 'MX', signal).then(
            (a) => a.authenticated,
            () => false,
          )
        : false
    const pending = item.rcpts.filter((r) => r.status === 'pending' || r.status === 'deferred')
    let last: Reply = localReply(451, '4.4.4', 'no MX host could be tried')
    // the MX host that gave `last`; undefined for a reply made here
    let lastHost: string | undefined
    let permanent = true
    const limit = this.#o.mxAddressLimit ?? 0
    let looked = 0
    let tried = 0
    const isSelf = this.#o.isSelf ?? isSelfAddress
    const resolved = new Map<MxHost, Promise<HostAddresses>>()
    const addressesOf = (h: MxHost) => {
      let addrs = resolved.get(h)
      if (addrs === undefined) {
        addrs = resolveHost(h.exchange, this.#o.dns, this.#o.preference, signal)
        resolved.set(h, addrs)
      }
      return addrs
    }
    let checkedPriority: number | null = null
    for (const [index, host] of mx.entries()) {
      if (limit > 0 && (looked >= limit || tried >= limit)) {
        log.info(`stop after ${looked} MX hosts and ${tried} addresses (mx_address_limit ${limit})`)
        break
      }
      let danePolicy: TlsPolicy | null = null
      if (dane && host.fromDns) {
        const state = await daneLookup(host.exchange, host.port, dane, mxSecure, signal)
        if (state.state === 'bogus') {
          looked++
          attempts.push({
            at: (this.#o.now ?? Date.now)(),
            mx: host.exchange,
            ip: '',
            policy: 'dane',
            result: 'failure',
            failure: 'dnssec-invalid',
          })
          last = localReply(451, '4.7.5', `DANE: TLSA lookup for ${host.exchange} failed: ${state.error}`)
          lastHost = undefined
          permanent = false
          log.info(`skip MX ${host.exchange}: ${last.lines[0]}`)
          continue
        }
        if (state.state === 'secure') {
          danePolicy = {
            ...policy,
            mode: 'dane',
            source: 'dane',
            dane: { tlsa: state.tlsa },
            fallbackToCleartext: false,
          }
          tlsa.set(host.exchange, state.tlsa)
        }
      }
      const lists = this.#o.tlsHosts?.()
      const policyAt = (ip: string) => danePolicy ?? hostPolicy(policy, lists, host, ip)
      const key = this.#poolKey(host)
      const pooled = await this.#takePooled(item, key, host, policyAt, log)
      if (pooled) {
        tried++
        const ip = pooled.target.ip
        try {
          const result = await this.#send(pooled, item, pending, host, ip, policyAt(ip), source, null)
          this.#o.pool.give(key, pooled, this.#o.egress?.()?.maxMessages(item))
          return { ...result, tlsAttempts: attempts, tlsa }
        } catch (err) {
          if (!(err instanceof SmtpFailure)) throw err
          pooled.close('transaction failed')
          last = err.reply
          lastHost = host.exchange
          permanent &&= err.reply.code >= 500 && err.stage !== 'auth'
          log.info(`${host.exchange}[${ip}]:${host.port}: ${err.message}`)
          if (pooled.bodyUsed) return { ...this.#unsent(pending, last, false, attempts, lastHost), tlsa }
        }
      }
      looked++
      if (!this.#o.localMxOk && host.fromDns && host.priority !== checkedPriority) {
        checkedPriority = host.priority
        // RFC 5321 §5.1: a host in the MX list relays for the domain only to MX hosts preferred over itself; another
        // backup would hand the message back
        const group = mx.slice(index).filter((h) => h.fromDns && h.priority === host.priority)
        const checked = limit > 0 ? group.slice(0, limit - looked + 1) : group
        const addrs = await Promise.all(checked.map(addressesOf))
        const self = checked.find((_, i) => (addrs[i] as HostAddresses).ips.some((ip) => isSelf(ip)))
        if (self !== undefined) {
          const reply = localReply(550, '5.4.6', `MX ${self.exchange} is this host`)
          if (host.priority === mx[0]?.priority) {
            last = reply
            lastHost = undefined
          }
          log.info(`skip MX hosts of preference ${host.priority} and above: ${reply.lines[0]}`)
          break
        }
      }
      const addrs = await addressesOf(host)
      const ips = addrs.ips
      if (ips.length === 0) {
        last = addrs.temporary
          ? localReply(451, '4.4.3', `MX ${host.exchange}: ${addrs.error}`)
          : localReply(550, '5.4.4', `MX ${host.exchange} has no address: ${addrs.error}`)
        lastHost = undefined
        permanent &&= last.code >= 500
        log.info(`skip MX ${host.exchange}: ${last.lines[0]}`)
        continue
      }
      for (const ip of ips) {
        if ((signal as AbortSignal | undefined)?.aborted || (limit > 0 && tried >= limit)) break
        tried++
        let client: SmtpClient | null = null
        const ipPolicy = policyAt(ip)
        try {
          const session = await this.#session(item, ip, host, ipPolicy, attempts, log, signal)
          client = session.client
          const result = await this.#send(client, item, pending, host, ip, ipPolicy, source, session.attempt)
          this.#o.pool.give(key, client, this.#o.egress?.()?.maxMessages(item))
          return { ...result, tlsAttempts: attempts, tlsa }
        } catch (err) {
          if (!(err instanceof SmtpFailure)) throw err
          client?.close('transaction failed')
          last = err.reply
          lastHost = host.exchange
          // a refused AUTH is the operator's credentials, not the message: retry
          permanent &&= err.reply.code >= 500 && err.stage !== 'auth'
          log.info(`${host.exchange}[${ip}]:${host.port}: ${err.message}`)
          // a body stream cannot be read twice: the next host gets it on the next attempt
          if (client?.bodyUsed) return { ...this.#unsent(pending, last, false, attempts, lastHost), tlsa }
        }
      }
    }
    return { ...this.#unsent(pending, last, permanent, attempts, lastHost), tlsa }
  }

  #unsent(
    rcpts: readonly QueueRecipient[],
    reply: Reply,
    permanent: boolean,
    attempts: TlsAttempt[],
    host: string | undefined,
  ) {
    const outcome = permanent && reply.code >= 500 ? 'bounced' : 'deferred'
    return {
      results: rcpts.map((rcpt) => ({ rcpt, outcome, reply, ...(host && { host }) }) as const),
      report: null,
      tlsAttempts: attempts,
      peerDsn: false,
    }
  }

  #target(ip: string, host: MxHost, policy: TlsPolicy) {
    const tls: TlsOptions = {
      mode: this.#o.implicitTls?.(host) ? 'implicit' : 'starttls',
      certStore: NO_CERTS,
      ...(this.#o.ca && { ca: this.#o.ca }),
      ...(this.#o.clientCert && { clientCert: this.#o.clientCert }),
      ...(policy.minVersion && { minVersion: policy.minVersion }),
      handshakeTimeoutMs: this.#o.timeouts.commandMs,
    }
    return {
      ip,
      port: host.port,
      servername: host.exchange,
      ...(host.bindIp && { localAddress: host.bindIp }),
      tls,
      connectTimeoutMs: this.#o.timeouts.connectMs,
    }
  }

  async #connect(item: QueueItem, ip: string, host: MxHost, policy: TlsPolicy, log: Logger, signal?: Cancellable) {
    const egress = this.#o.egress?.()
    await egress?.connect(item, signal)
    return SmtpClient.connect(
      this.#target(ip, host, policy),
      { helo: egress?.ehlo(host.bindIp) ?? this.#o.helo, mode: this.#o.mode, timeouts: this.#o.timeouts },
      this.#dial,
      log,
      signal as AbortSignal | undefined,
    )
  }

  /**
   * The TLS step for this connection: `planTls` (t1-smtp), or for a DANE host RFC 7672 §2.2: STARTTLS is mandatory and
   * the certificate chain must match a TLSA record (no cleartext, no WebPKI).
   */
  #step(policy: TlsPolicy, client: SmtpClient, host: MxHost): Step {
    if (policy.mode !== 'dane') return planTls(policy, client.capabilities, client.tls)
    if (!client.tls)
      return client.capabilities.has('STARTTLS') ? { step: 'starttls' } : { step: 'fail', report: 'dane-required' }
    const tlsa = policy.dane?.tlsa ?? []
    // RFC 7672 §3.1.3: a secure RRset with no usable record still makes TLS mandatory, unauthenticated
    if (tlsa.some(usable) && !matchTlsa(tlsa, client.tls.peerChain ?? [], host.exchange).ok) {
      return { step: 'fail', report: 'tlsa-invalid' }
    }
    if (policy.requireTls && !client.capabilities.has('REQUIRETLS'))
      return { step: 'fail', report: 'validation-failure' }
    return { step: 'proceed', report: 'success' }
  }

  #poolKey(host: MxHost): string {
    return [
      host.port,
      host.exchange,
      host.bindIp ?? '',
      this.#o.mode,
      host.auth?.user ?? '',
      this.#o.implicitTls?.(host) ? 'tls' : '',
    ].join('|')
  }

  async #takePooled(
    item: QueueItem,
    key: string,
    host: MxHost,
    policyAt: (ip: string) => TlsPolicy,
    log: Logger,
  ): Promise<SmtpClient | null> {
    const pooled = await this.#o.pool.take(key)
    if (!pooled) return null
    if (
      (!this.#o.localMxOk && host.fromDns && (this.#o.isSelf ?? isSelfAddress)(pooled.target.ip)) ||
      this.#step(policyAt(pooled.target.ip), pooled, host).step !== 'proceed'
    ) {
      void pooled.quit()
      return null
    }
    pooled.bind(log)
    pooled.log.info(`reusing connection for ${item.id} (message ${pooled.messages + 1})`)
    return pooled
  }

  /** Opens a new connection with STARTTLS and AUTH as the policy and host require. */
  async #session(
    item: QueueItem,
    ip: string,
    host: MxHost,
    policy: TlsPolicy,
    attempts: TlsAttempt[],
    log: Logger,
    signal?: Cancellable,
  ): Promise<{ client: SmtpClient; attempt: TlsAttempt | null }> {
    const now = this.#o.now ?? Date.now
    const record = (result: TlsAttempt['result'], client: SmtpClient | null, failure?: TlsFailureType) => {
      const a: TlsAttempt = {
        at: now(),
        mx: host.exchange,
        ip,
        policy: policy.mode,
        result,
        ...(failure && { failure }),
        ...(client?.tls && { version: client.tls.version, cipher: client.tls.cipher }),
        ...(client?.tls?.group && { group: client.tls.group }),
      }
      attempts.push(a)
      return a
    }
    let client = await this.#connect(item, ip, host, policy, log, signal)
    let step: Step = this.#step(policy, client, host)
    if (step.step === 'starttls') {
      try {
        await client.starttls()
        step = this.#step(policy, client, host)
      } catch (err) {
        if (!(err instanceof SmtpFailure)) throw err
        client.close('STARTTLS failed')
        // a connection lost before the 220 or after the TLS session answered is no TLS failure: no cleartext retry
        if (!(err.stage === 'tls' || (err.stage === 'starttls' && err.remote))) throw err
        const failure: TlsFailureType = err.remote ? 'starttls-not-supported' : 'validation-failure'
        record('failure', null, failure)
        if (!policy.fallbackToCleartext) throw new SmtpFailure('starttls', tlsFailureReply(failure, policy), false)
        log.info(`${host.exchange}[${ip}]: STARTTLS failed (${err.message}); retrying in cleartext`)
        client = await this.#connect(item, ip, host, { ...policy, mode: 'none' }, log, signal)
        step = { step: 'proceed', report: 'cleartext' }
      }
    }
    if (step.step === 'fail') {
      record('failure', client, step.report)
      client.close('TLS policy not met')
      throw new SmtpFailure('starttls', tlsFailureReply(step.report, policy), false)
    }
    const report = (step as Extract<Step, { step: 'proceed' }>).report
    const attempt = !client.tls
      ? record('cleartext', client)
      : report === 'success'
        ? record('success', client)
        : record('failure', client, report as TlsFailureType)
    if (host.auth) {
      try {
        await client.auth(host.auth.user, host.auth.pass, { cleartext: policy.mode === 'none' })
      } catch (err) {
        client.close('AUTH failed')
        throw err
      }
    }
    return { client, attempt }
  }

  async #send(
    client: SmtpClient,
    item: QueueItem,
    rcpts: readonly QueueRecipient[],
    host: MxHost,
    ip: string,
    policy: TlsPolicy,
    source: BodySource,
    attempt: TlsAttempt | null,
  ): Promise<Omit<SmtpDeliveryResult, 'tlsAttempts'>> {
    const caps = client.capabilities
    const bodyParam = String(item.mailParams.BODY ?? '').toUpperCase()
    const head = await source.head()
    const downgraded = caps.has('SMTPUTF8') ? null : downgrade(item, rcpts, head)
    const sendable = downgraded ? downgraded.sendable : rcpts
    const params = mailParams(caps, {
      size: item.size + (downgraded?.sizeChange ?? 0),
      eightBit: bodyParam === '8BITMIME' || bodyParam === 'BINARYMIME',
      utf8:
        downgraded === null &&
        (item.mailParams.SMTPUTF8 !== undefined ||
          isUtf8(item.mailFrom.address) ||
          rcpts.some((r) => isUtf8(r.address.address)) ||
          (head !== null && hasUtf8Headers(head))),
      requireTls: policy.requireTls,
      dsn: item.dsn,
    })
    if (params.error === true) {
      const why = params as Unsendable
      const reply = localReply(why.permanent ? 554 : 452, why.enhanced, why.text)
      return {
        results: rcpts.map((rcpt) => ({ rcpt, outcome: 'bounced' as const, reply })),
        report: null,
        peerDsn: false,
      }
    }
    const refused = (downgraded?.refused ?? []).map(([rcpt, reply]) => ({ rcpt, outcome: 'bounced' as const, reply }))
    if (sendable.length === 0) return { results: refused, report: null, peerDsn: false }
    const env = {
      from: downgraded?.from ?? item.mailFrom.address,
      mailParams: params as EsmtpParams,
      rcpts: sendable.map((r) => ({
        address: downgraded?.wire.get(r) ?? r.address.address,
        params: rcptParams(caps, recipientDsn(r.params), (params as EsmtpParams).SMTPUTF8 === true),
      })),
    }
    const tx = await client.transaction(env, source.stream(downgraded?.head))
    const results: HostOutcome[] = []
    let lmtpIndex = 0
    sendable.forEach((rcpt, i) => {
      let reply = ok(tx.mail) ? (tx.rcpts[i] as Reply) : tx.mail
      // RFC 5321 §4.5.3.1.10: some servers refuse recipients past their per-message limit with 552, not 452
      const overLimit = reply !== tx.mail && reply.code === 552
      if (ok(reply)) reply = (tx.lmtp ? tx.lmtp[lmtpIndex++] : tx.final) ?? reply
      const outcome = ok(reply) ? 'delivered' : reply.code >= 500 && !overLimit ? 'bounced' : 'deferred'
      results.push({ rcpt, outcome, reply, host: host.exchange })
    })
    for (const r of refused) results.push(r)
    const delivered = results.filter((r) => r.outcome === 'delivered').map((r) => r.rcpt)
    const report: DeliveryReport | null =
      delivered.length && tx.final
        ? {
            host: host.exchange,
            ip,
            response: tx.final,
            delayMs: (this.#o.now ?? Date.now)() - item.queuedAt,
            port: host.port,
            mode: this.#o.mode === 'lmtp' ? 'LMTP' : 'SMTP',
            delivered,
            secured: client.tls !== null,
            authenticated: client.authenticated,
            tls: attempt,
          }
        : null
    return { results, report, peerDsn: caps.has('DSN') }
  }
}
