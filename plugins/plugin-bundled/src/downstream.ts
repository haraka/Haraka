import type { CertStore, Logger, Reply } from '@haraka/core'
import { inAddressList } from '@haraka/core/public-net'
import { type HostList, SmtpClient, SmtpFailure, socketDialer } from '@haraka/outbound'
import type { ForwardConfig, ForwardRoute } from './smtp-forward.ts'

/** v3 `tls=` toward a backend (outbound, smtp_forward, smtp_proxy, auth_proxy): credentials go only over TLS unless `none`. */
export type TlsMode = 'none' | 'opportunistic' | 'required' | 'verified'

export const TLS_MODES: readonly string[] = ['none', 'opportunistic', 'required', 'verified']

// WHY: a client connection never asks its certificate store; the wire driver reads it only for servers
/* node:coverage ignore next 1 */
const NO_CERTS: CertStore = { name: 'none', lookup: () => Promise.resolve(null) }

export type Outcome = { ok: true; reply: Reply } | { ok: false; reply: Reply; temporary: boolean }

export const failed = (err: unknown): Outcome => {
  // WHY: anything but an SMTP failure is a bug, which the kernel answers like any plugin crash (4xx)
  /* node:coverage ignore next 1 */
  if (!(err instanceof SmtpFailure)) throw err
  return { ok: false, temporary: err.reply.code < 500, reply: err.reply }
}

const refusal = (code: number, enhanced: '4.7.4' | '4.7.5', text: string): Outcome => ({
  ok: false,
  temporary: true,
  reply: { code, enhanced, lines: [text] },
})

/**
 * A downstream session ready for MAIL (smtp_forward, smtp_proxy): connect, STARTTLS by the route's `tls` mode
 * (`[tls]` rejectUnauthorized, no_tls_hosts, force_tls_hosts as in v3), then AUTH. A refusal comes back as
 * an Outcome and the connection is closed. `signal` ends the connection with it: smtp_forward passes the phase's;
 * smtp_proxy's connection outlives its phase.
 */
export async function openDownstream(
  cfg: ForwardConfig,
  r: ForwardRoute,
  opts: { helo: string; log: Logger; signal?: AbortSignal },
): Promise<SmtpClient | Outcome> {
  let client: SmtpClient
  try {
    client = await SmtpClient.connect(
      {
        ip: r.host,
        port: r.port,
        servername: r.host,
        tls: {
          mode: 'starttls',
          certStore: NO_CERTS,
          ...(cfg.tls.minVersion ? { minVersion: cfg.tls.minVersion } : {}),
        },
        connectTimeoutMs: cfg.main.connect_timeout * 1000,
      },
      { helo: opts.helo, mode: 'smtp', timeouts: { greetingMs: 30_000, commandMs: 30_000, dataEndMs: 600_000 } },
      socketDialer,
      opts.log,
      opts.signal,
    )
  } catch (err) {
    return failed(err)
  }
  const ready = await prepare(client, cfg, r).catch(failed)
  if (ready === null) return client
  void client.quit()
  return ready
}

const listed = (list: HostList, host: string) =>
  list.names.has(host.toLowerCase()) || inAddressList(list.addresses, host)

/** v3 smtp_client.get_tls_mode: the route's mode, `[tls] no_tls_hosts` lowers it to none, force_tls_hosts (wins) to verified. */
export function tlsModeFor(cfg: ForwardConfig, r: ForwardRoute): TlsMode {
  if (listed(cfg.tls.force_tls_hosts, r.host)) return 'verified'
  if (listed(cfg.tls.no_tls_hosts, r.host)) return 'none'
  return r.tls ?? cfg.main.tls
}

async function prepare(client: SmtpClient, cfg: ForwardConfig, r: ForwardRoute): Promise<Outcome | null> {
  const mode = tlsModeFor(cfg, r)
  const mandatory = mode === 'required' || mode === 'verified'
  if (mode !== 'none' && client.capabilities.has('STARTTLS')) {
    // v3 #3676: a peer that refuses STARTTLS still takes mail in cleartext, unless TLS is required (AUTH needs TLS)
    const tls = await client.starttls().catch((err: unknown) => {
      if (err instanceof SmtpFailure && err.stage === 'starttls' && err.remote) return null
      throw err
    })
    if (tls === null) {
      if (mandatory) return refusal(451, '4.7.4', `${r.host} refused STARTTLS`)
    } else if ((mode === 'verified' || cfg.tls.rejectUnauthorized) && !tls.verified) {
      return refusal(451, '4.7.5', `${r.host}: certificate not verified`)
    }
  } else if (mandatory) {
    return refusal(451, '4.7.4', `${r.host} does not offer STARTTLS`)
  }
  if (r.auth_user) await client.auth(r.auth_user, r.auth_pass, { cleartext: mode === 'none' })
  return null
}
