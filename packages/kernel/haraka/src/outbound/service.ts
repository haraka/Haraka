import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { createSecureContext } from 'node:tls'
import { parse as parseYaml } from 'yaml'
import { schema } from '@haraka/config/schema'
import { clockServiceRef, dnsServiceRef, HarakaError, type HookKernel, kvServiceRef, metricsServiceRef } from '#core'
import { type OutboundHooks, type OutboundTransport, queueStoreRef } from '#queue'
import { directoryServiceRef } from '#sasl'
import type { HarakaService, ServiceContext, ServiceFactory } from 'haraka'
import { outboundConfigSchema, type ServiceSettings, toSettings, v3TlsIniSchema } from './config.ts'
import type { Dialer } from './dial.ts'
import { stubResolver } from './dns/client.ts'
import { egressAdmin, egressAdminRef } from './egress-admin.ts'
import { type DkimKeyStore, dkimKeyStoreRef, dkimSignConfigShape, dkimSignedNote, fileKeyStore } from './dkim/plugin.ts'
import { type DkimKey, withSignatures } from './dkim/sign.ts'
import { dsnReporter, dsnReporterRef, type GeneratedMessage, type PrepareGenerated } from './dsn-queue.ts'
import { httpsStsFetch, kvStsCache, memoryStsCache, type StsFetch, StsResolver } from './mta-sts.ts'
import { ConnectionPool } from './pool.ts'
import { OutboundRunner, viaRelay } from './runner.ts'
import { type BounceRule, compileBouncePack, shippedBounceRules, validateBouncePack } from './bounce.ts'
import { compileShaping, ShapingError, type ShapingLayer, validateLayer } from './shaping.ts'
import { TrafficShaper } from './traffic.ts'
import { MemoryShapingCoordinator, type ShapingBackend } from './tsa.ts'
import { TlsReportCollector, tlsReportsServiceRef } from './tls-rpt.ts'
import { sendTlsReports, untilUtcMidnight } from './tls-rpt-send.ts'
import { SmtpTransport } from './transport.ts'

/**
 * The keys of `host`, else of its nearest parent domain that has keys: a quickstart install's key is for the mail
 * domain, while MAILER-DAEMON@<host> sends the reports, and a parent's signature is aligned under DMARC's relaxed
 * mode (RFC 7489 §3.1.1).
 */
async function domainKeys(store: DkimKeyStore, host: string): Promise<readonly DkimKey[]> {
  for (let d = host; d.includes('.'); d = d.slice(d.indexOf('.') + 1)) {
    const found = await store.keys(d)
    if (found.length) return found
  }
  return []
}

export interface OutboundServiceOptions {
  /** Transports besides the built-in `smtp` and `lmtp` (an ESP API, the local store). */
  readonly transports?: readonly OutboundTransport[]
  readonly dialer?: Dialer
  readonly stsFetch?: StsFetch
  /** Extra trusted CAs for SMTP and MTA-STS certificates, next to `tls.ca`. */
  readonly ca?: readonly (string | Uint8Array)[]
  /** For `main.me` when unset; the server's name (config/me) by default. */
  readonly hostname?: string
  /** The config dir dkim_sign.ini `keys_dir` is relative to (as `dkimSignPlugin`'s); default `./config`. */
  readonly configDir?: string
  /** Runs before a DSN or TLS report is signed and queued: haraka runs `pre_send_trans_email` here, as v3 did. */
  readonly beforeQueue?: PrepareGenerated
  /**
   * Where shaping overrides live (a supervised worker: the supervisor, over IPC), how many workers share this host's
   * limits and which of them this is (from 1). Unset: a coordinator in this process, one worker.
   */
  readonly shaping?: {
    readonly backend: ShapingBackend
    readonly workers: number
    readonly worker?: number
    /** Every worker leases every item (`TrafficShaperOptions.sharedQueue`). */
    readonly sharedQueue?: boolean
  }
}

/** The shipped rules, under config/shaping.json and config/shaping.yaml. */
export const SHAPING_BASELINE = path.join(import.meta.dirname, '..', '..', 'data', 'outbound', 'shaping.yaml')

/** One rules file for the config loader: checked on its own; layers are merged and cross-checked on compile. */
export const shapingLayerSchema = {
  '~standard': {
    version: 1 as const,
    vendor: 'haraka',
    validate(value: unknown) {
      try {
        return { value: validateLayer(value) }
      } catch (err) {
        if (!(err instanceof ShapingError)) throw err
        return { issues: [{ message: err.message, path: err.path }] }
      }
    },
  },
}

/** The operator's bounce rule packs, in the order they are tried; they come before the shipped packs. */
export const BOUNCE_RULE_FILES = ['bounce_rules.yaml', 'bounce_rules.json'] as const

/** One operator bounce rule pack for the config loader. */
export const bouncePackSchema = (file: string) => ({
  '~standard': {
    version: 1 as const,
    vendor: 'haraka',
    validate(value: unknown) {
      try {
        return { value: validateBouncePack(value, file) }
      } catch (err) {
        if (!(err instanceof ShapingError)) throw err
        return { issues: [{ message: err.message, path: err.path }] }
      }
    },
  },
})

/** The operator's packs from `config`, then the shipped ones. */
export async function loadBounceRules(
  config: Pick<ServiceContext['config'], 'load'>,
  onChange?: (rules: readonly BounceRule[]) => void,
): Promise<() => readonly BounceRule[]> {
  const files = await Promise.all(BOUNCE_RULE_FILES.map((f) => config.load(f, bouncePackSchema(f))))
  const compile = () => [
    ...files.flatMap((h, i) => compileBouncePack(h.current().value, BOUNCE_RULE_FILES[i] as string).rules),
    ...shippedBounceRules(),
  ]
  let rules = compile()
  for (const h of files)
    h.subscribe(() => {
      rules = compile()
      onChange?.(rules)
    })
  return () => rules
}

/** A PEM file in config/, as v3 read tls.ini's `key` and `cert`. */
async function configPem(ctx: ServiceContext, file: string): Promise<Uint8Array> {
  const pem = await ctx.config.raw(file, 'binary')
  if (!(pem instanceof Uint8Array)) throw new HarakaError('CONFIG_INVALID', `outbound client certificate: no ${file}`)
  return pem
}

/**
 * The outbound delivery service: it reads `outbound.ini`, takes the queue store, DNS and
 * optionally KV and clock services by ref, and provides the TLS-RPT collector (`tlsReportsServiceRef`) and the DSN
 * reporter for the delivery step's final outcomes (`dsnReporterRef`). Pool and
 * timeout settings apply at start; `enabled`, scheduling, retry, DSN and TLS settings follow config reloads.
 */
export function outboundService(opts: OutboundServiceOptions = {}): ServiceFactory {
  return async (ctx): Promise<HarakaService> => {
    const log = ctx.log.child({ origin: 'outbound' })
    const handle = await ctx.config.load('outbound.ini', outboundConfigSchema)
    const tlsIni = await ctx.config.load('tls.ini', v3TlsIniSchema)
    const read = () => toSettings(handle.current().value, opts.hostname ?? ctx.me, tlsIni.current().value)
    let settings: ServiceSettings = read()
    // from start to drain, delivery follows `enabled` across reloads; null outside that window
    let delivering: boolean | null = null
    const applyEnabled = (live = delivering !== null) => {
      if (!live || delivering === settings.enabled) return
      delivering = settings.enabled
      if (delivering) runner.start()
      else runner.stop()
      log.info(`outbound delivery ${delivering ? 'enabled' : 'disabled'} (outbound.ini main.enabled=${delivering})`)
    }
    const reload = (file: string) => () => {
      try {
        settings = read()
      } catch (err) {
        log.error(`${file} reload ignored: ${(err as Error).message}`)
      }
      applyEnabled()
    }
    handle.subscribe(reload('outbound.ini'))
    tlsIni.subscribe(reload('tls.ini'))
    const store = ctx.services.get(queueStoreRef)
    const dns = ctx.services.get(dnsServiceRef)
    const kv = ctx.services.find(kvServiceRef)
    const clock = ctx.services.find(clockServiceRef)
    const caFile = settings.caFile ? [await readFile(settings.caFile, 'utf8')] : []
    const clientCert = settings.clientCert && {
      key: await configPem(ctx, settings.clientCert.key),
      cert: await configPem(ctx, settings.clientCert.cert),
    }
    // checked at start: a pair TLS cannot use fails every STARTTLS here, and opportunistic TLS retries those in cleartext
    if (clientCert) {
      try {
        createSecureContext({ key: clientCert.key as Buffer, cert: clientCert.cert as Buffer })
      } catch (err) {
        throw new HarakaError('CONFIG_INVALID', `outbound client certificate: ${(err as Error).message}`)
      }
    }
    const ca = opts.ca || caFile.length ? [...(opts.ca ?? []), ...caFile] : undefined
    const pool = new ConnectionPool({
      maxMessages: settings.pool.maxMessages,
      idleMs: settings.pool.idleMs,
      maxIdlePerKey: settings.maxPerDestination,
    })
    const dane = settings.daneResolver ? stubResolver(settings.daneResolver) : undefined
    const transport = (name: string, mode: 'smtp' | 'lmtp') =>
      new SmtpTransport({
        name,
        mode,
        helo: settings.me,
        dns,
        pool,
        ...(opts.dialer && { dialer: opts.dialer }),
        preference: settings.preference,
        localMxOk: settings.localMxOk,
        mxAddressLimit: settings.mxAddressLimit,
        timeouts: settings.timeouts,
        ...(ca && { ca }),
        ...(clientCert && { clientCert }),
        ...(clock && { now: () => clock.now() }),
        ...(dane && { dane }),
        tlsHosts: () => settings.tlsHosts,
        egress: () => shaping(),
        implicitTls: (host) =>
          settings.relay?.implicitTls === true &&
          host.exchange === settings.relay.host &&
          host.port === settings.relay.port,
      })
    const transports = new Map<string, OutboundTransport>([
      ['smtp', transport('smtp', 'smtp')],
      ['lmtp', transport('lmtp', 'lmtp')],
    ])
    for (const t of opts.transports ?? []) transports.set(t.name, t)
    const reports = new TlsReportCollector(clock?.now())
    const sts = new StsResolver({
      dns,
      fetch: opts.stsFetch ?? httpsStsFetch({ dns, ...(ca && { ca }) }),
      cache: kv ? kvStsCache(kv) : memoryStsCache(),
      ...(clock && { clock }),
    })
    // as dkim_sign and the ARC sealer: the key store service (haraka-suite/onboard/dkim), else dkim_sign.ini keys_dir; a
    // domain without keys there is signed only by a v3 signer in `beforeQueue` (haraka-plugin-dkim)
    const keys =
      ctx.services.find(dkimKeyStoreRef) ??
      fileKeyStore(
        path.resolve(
          opts.configDir ?? 'config',
          (await ctx.config.load('dkim_sign.ini', schema(dkimSignConfigShape))).current().value.main.keys_dir,
        ),
      )
    // a v3 signer in `beforeQueue` sets dkim_signed, as on queue_outbound: one signature per domain and message
    const prepare = async (mail: GeneratedMessage): Promise<GeneratedMessage> => {
      const ready = opts.beforeQueue ? await opts.beforeQueue(mail) : mail
      if (ready.notes[dkimSignedNote.name]) return ready
      return { ...ready, message: withSignatures(ready.message, await domainKeys(keys, settings.me)) }
    }
    const localDomain = async (domain: string) => {
      const info = await ctx.services.find(directoryServiceRef)?.domain(domain)
      return ['local', 'alias'].includes(String(info?.kind))
    }
    const coordinator = opts.shaping ? null : new MemoryShapingCoordinator(clock ? () => clock.now() : undefined)
    const backend = opts.shaping?.backend ?? (coordinator as MemoryShapingCoordinator)
    const baseline = validateLayer(parseYaml(readFileSync(SHAPING_BASELINE, 'utf8')))
    const ruleFiles = [
      await ctx.config.load('shaping.json', shapingLayerSchema),
      await ctx.config.load('shaping.yaml', shapingLayerSchema),
    ]
    const rules = () => compileShaping([baseline, ...ruleFiles.map((f) => f.current().value as ShapingLayer)])
    const makeShaper = () =>
      new TrafficShaper({
        dns,
        shaping: rules(),
        backend,
        workers: opts.shaping?.workers ?? 1,
        worker: opts.shaping?.worker ?? 1,
        sharedQueue: opts.shaping?.sharedQueue ?? false,
        log,
        ...(clock && { now: () => clock.now() }),
        ...(ctx.services.find(metricsServiceRef) && { metrics: ctx.services.find(metricsServiceRef) }),
      })
    // made when shaping is first on, so an install that never enables it pays nothing; bad rules at boot fail the boot
    let shaper: TrafficShaper | null = settings.shaping ? makeShaper() : null
    let broken = false
    const shaping = (): TrafficShaper | null => {
      if (!settings.shaping) return null
      if (shaper === null && !broken) {
        try {
          shaper = makeShaper()
        } catch (err) {
          broken = true
          log.error(`traffic shaping stays off until the rules are fixed: ${(err as Error).message}`)
        }
      }
      return shaper
    }
    for (const file of ruleFiles) {
      file.subscribe(() => {
        broken = false
        if (!shaper) return
        try {
          shaper.setShaping(rules())
          log.info(`${file.current().name} reloaded`)
        } catch (err) {
          log.error(`${file.current().name} reload ignored: ${(err as Error).message}`)
        }
      })
    }
    const bounceRules = await loadBounceRules(ctx.config, () => log.info('bounce rule packs reloaded'))
    const runner = new OutboundRunner({
      store,
      bounceRules,
      // HarakaHooks extends OutboundHooks: the composed kernel serves every outbound hook
      kernel: ctx.kernel as unknown as HookKernel<OutboundHooks>,
      transports,
      dns,
      sts,
      // read per event: a disabled collector is never reset by sending, so it must not collect
      tlsReports: {
        record: (event) => {
          if (settings.tlsRpt.enabled) reports.record(event)
        },
      },
      settings: () => settings,
      log,
      ...(clock && { clock }),
      prepare,
      ...(ctx.services.find(metricsServiceRef) && { metrics: ctx.services.find(metricsServiceRef) }),
      localDomain,
      shaper: shaping,
    })
    let reportTimer: NodeJS.Timeout | undefined
    const sendReports = async () => {
      const results = await sendTlsReports(reports, {
        dns,
        store,
        org: { name: settings.tlsRpt.org, contact: settings.tlsRpt.contact },
        from: settings.tlsRpt.from,
        me: settings.me,
        prepare,
      })
      for (const r of results) log[r.ok ? 'info' : 'warn'](`TLS-RPT for ${r.domain} to ${r.uri}: ${r.detail}`)
    }
    const scheduleReports = () => {
      reportTimer = setTimeout(
        () => {
          if (settings.tlsRpt.enabled)
            void sendReports().catch((err: Error) => log.error('TLS-RPT sending failed', err))
          // what was collected before a reload turned reporting off
          else reports.reset((clock ?? Date).now())
          scheduleReports()
        },
        untilUtcMidnight((clock ?? Date).now()),
      )
      reportTimer.unref()
    }
    return {
      name: 'outbound',
      provides: [
        { ref: tlsReportsServiceRef, impl: reports },
        {
          ref: dsnReporterRef,
          impl: dsnReporter({
            store,
            settings: () => settings,
            log,
            localDomain,
            prepare,
            ...(clock && { now: () => clock.now() }),
          }),
        },
        {
          ref: egressAdminRef,
          impl: egressAdmin({
            shaper: shaping,
            backend,
            relay: (d) => viaRelay(d, settings),
            now: clock ? () => clock.now() : Date.now,
          }),
        },
      ],
      async start() {
        scheduleReports()
        applyEnabled(true)
      },
      async drain(deadlineMs) {
        clearTimeout(reportTimer)
        delivering = null
        await runner.drain(deadlineMs)
        await pool.close()
        shaper?.close()
        backend.close()
      },
      health: () => [
        {
          name: 'outbound',
          ok: true,
          detail: `${runner.active} active, ${pool.idle} idle connections, ${runner.counts.attempts} attempts`,
        },
      ],
    }
  }
}
