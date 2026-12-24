import { schema } from '@haraka/config/schema'
import { type DirectoryBackend, directoryServiceRef } from '#auth'
import type { Cancellable, Logger, TlsCredentials } from 'haraka/core'
import type { HarakaService, HttpMount, ServiceContext, ServiceFactory } from 'haraka'
import { autodiscoverError, autodiscoverXml, OUTLOOK_SCHEMA, parsePoxRequest } from './autodiscover.ts'
import {
  type AutoconfigConfig,
  autoconfigConfigShape,
  type ClientSettings,
  clientSettings,
  parseAddress,
} from './config.ts'
import { languageOfRef, languageOfRequest, type LanguageOf } from '../i18n-server.ts'
import { signedProfile } from './cms.ts'
import { loadProfileText, mobileconfig } from './mobileconfig.ts'
import { mozillaConfig } from './mozilla.ts'
import { mtaStsPolicy } from './mta-sts.ts'

/** Which mail domains this server answers for; absent = every domain. */
export type DomainCheck = (domain: string, signal: Cancellable) => Promise<boolean>

/** The TLS credentials a client sees for a host name; null when the server has none. */
export type CertificateSource = (host: string) => Promise<TlsCredentials | null>

export interface AutoconfigOptions {
  /** Default: the directory's domains (local or alias) when a directory is installed, else every domain. */
  readonly domains?: DomainCheck
  /**
   * The server's certificate for `autoconfig.ini [main] host`, which signs the Apple profile (CMS, RFC 5652) so iOS
   * shows it "Verified". Without one the profile goes out unsigned; a key that cannot sign is a logged warning and an
   * unsigned profile.
   */
  readonly certificate?: CertificateSource
  /** Default: silent. */
  readonly log?: Pick<Logger, 'warn'>
  /** The language service, read at each request: it may start after this one. Default: `Accept-Language` and English. */
  readonly language?: () => Pick<LanguageOf, 'forRequest'> | undefined
}

export function directoryDomains(dir: DirectoryBackend): DomainCheck {
  return async (domain, signal) => {
    const d = await dir.domain(domain, signal)
    return d !== null && d.kind !== 'relay'
  }
}

const MAX_POX_BYTES = 64 * 1024

// Node and browsers take any Uint8Array; the DOM typings (the UI packages' type check) want an ArrayBuffer-backed one.
const text = (body: string | Uint8Array, type: string, status = 200, extra: Record<string, string> = {}) =>
  new Response(body as RequestInit['body'], {
    status,
    headers: { 'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', ...extra },
  })
/** Malformed percent-encoding is an address that matches nothing (404), not a thrown 500. */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return ''
  }
}

const notFound = () => text('not found\n', 'text/plain; charset=utf-8', 404)
const XML = 'application/xml; charset=utf-8'
const ASPEN_CONFIG = 'application/x-apple-aspen-config'

async function readLimited(request: Request): Promise<string | null> {
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_POX_BYTES) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** The host name of the request without a client-config label (`autoconfig.`, `autodiscover.`, `mta-sts.`). */
export function domainOfHost(request: Request, label: string): string {
  const host = new URL(request.url).hostname.toLowerCase()
  return host.startsWith(`${label}.`) ? host.slice(label.length + 1) : host
}

/** The routes, over settings read at each request (autoconfig.ini hot-reloads). */
export function autoconfigMounts(settings: () => ClientSettings, opts: AutoconfigOptions = {}): HttpMount[] {
  const known = async (domain: string, signal: Cancellable) => (opts.domains ? opts.domains(domain, signal) : true)

  const mozilla: HttpMount['handle'] = async (request, signal) => {
    if (request.method !== 'GET') return text('method not allowed\n', 'text/plain', 405, { allow: 'GET' })
    const given = new URL(request.url).searchParams.get('emailaddress')
    const domain = given === null ? domainOfHost(request, 'autoconfig') : parseAddress(given)?.domain
    if (!domain || !(await known(domain, signal))) return notFound()
    return text(mozillaConfig(settings(), domain), XML)
  }

  const autodiscover: HttpMount['handle'] = async (request, signal) => {
    const url = new URL(request.url)
    const path = url.pathname.toLowerCase()
    if (path.startsWith('/autodiscover/autodiscover.json')) {
      const email = safeDecode(path.split('/')[4] ?? '') || url.searchParams.get('Email')
      const address = parseAddress(email)
      if (!address || !(await known(address.domain, signal))) return notFound()
      const proto = url.searchParams.get('Protocol') ?? ''
      if (proto.toLowerCase() !== 'autodiscoverv1')
        return Response.json(
          { ErrorCode: 'InvalidProtocol', ErrorMessage: `The given protocol value '${proto}' is invalid.` },
          { status: 400 },
        )
      return Response.json({
        Protocol: 'AutodiscoverV1',
        Url: `https://${settings().host}/autodiscover/autodiscover.xml`,
      })
    }
    if (path !== '/autodiscover/autodiscover.xml') return notFound()
    if (request.method === 'GET') return text(autodiscoverError(600, 'Invalid Request'), XML)
    if (request.method !== 'POST') return text('method not allowed\n', 'text/plain', 405, { allow: 'GET, POST' })
    const body = await readLimited(request)
    if (body === null) return text('request too large\n', 'text/plain', 413)
    const pox = parsePoxRequest(body)
    if (pox.schema !== null && pox.schema !== OUTLOOK_SCHEMA)
      return text(autodiscoverError(601, 'Provider is not available'), XML)
    const address = parseAddress(pox.email)
    if (!address || !(await known(address.domain, signal))) return text(autodiscoverError(600, 'Invalid Request'), XML)
    return text(autodiscoverXml(settings(), `${address.local}@${address.domain}`), XML)
  }

  const mtaSts: HttpMount['handle'] = async (request, signal) => {
    if (request.method !== 'GET') return text('method not allowed\n', 'text/plain', 405, { allow: 'GET' })
    const policy = mtaStsPolicy(settings().mtaSts)
    if (policy === null || !(await known(domainOfHost(request, 'mta-sts'), signal))) return notFound()
    return text(policy, 'text/plain; charset=utf-8')
  }

  let signFailure = ''
  const apple: HttpMount['handle'] = async (request, signal) => {
    if (request.method !== 'GET') return text('method not allowed\n', 'text/plain', 405, { allow: 'GET' })
    const address = parseAddress(new URL(request.url).searchParams.get('email'))
    if (!address || !(await known(address.domain, signal))) return notFound()
    const email = `${address.local}@${address.domain}`
    const { locale, headers: language } = opts.language?.()?.forRequest(request) ?? languageOfRequest(request, 'en')
    await loadProfileText(locale)
    const profile = mobileconfig(settings(), email, locale)
    if (profile === null) return notFound()
    const headers = { 'content-disposition': `attachment; filename="${address.domain}.mobileconfig"`, ...language }
    const unsigned = () => text(profile, ASPEN_CONFIG, 200, headers)
    if (!opts.certificate) return unsigned()
    try {
      const creds = await opts.certificate(settings().host)
      return creds ? text(signedProfile(profile, creds), ASPEN_CONFIG, 200, headers) : unsigned()
    } catch (err) {
      // one line per cause: the condition does not change between requests
      const reason = (err as Error).message
      if (signFailure !== reason) {
        signFailure = reason
        opts.log?.warn(`mobileconfig served unsigned: ${reason}`)
      }
      return unsigned()
    }
  }

  const mount = (prefix: string, handle: HttpMount['handle']): HttpMount => ({ prefix, auth: 'none', handle })
  return [
    mount('/.well-known/autoconfig/mail/config-v1.1.xml', mozilla),
    mount('/mail/config-v1.1.xml', mozilla),
    mount('/autodiscover', autodiscover),
    mount('/Autodiscover', autodiscover),
    mount('/AutoDiscover', autodiscover),
    mount('/.well-known/mta-sts.txt', mtaSts),
    mount('/mobileconfig', apple),
  ]
}

/** Loads autoconfig.ini (hot reload) and resolves it against config/me. */
export async function loadClientSettings(ctx: Pick<ServiceContext, 'config' | 'me'>): Promise<() => ClientSettings> {
  const handle = await ctx.config.load('autoconfig.ini', schema(autoconfigConfigShape))
  let current = clientSettings(handle.current().value as AutoconfigConfig, ctx.me)
  handle.subscribe((next) => {
    current = clientSettings(next.value as AutoconfigConfig, ctx.me)
  })
  return () => current
}

/**
 * Client autoconfiguration on the shared HTTP listener, all `auth: none`. The Apple profile
 * is signed with the certificate the server presents for `autoconfig.ini [main] host`: ACME's when it has one, else
 * tls.ini's, as every TLS listener.
 */
export function autoconfigService(opts: AutoconfigOptions = {}): ServiceFactory {
  return async (ctx: ServiceContext): Promise<HarakaService> => {
    const settings = await loadClientSettings(ctx)
    const dir = ctx.services.find(directoryServiceRef)
    const domains = opts.domains ?? (dir ? directoryDomains(dir) : undefined)
    const store = ctx.certStore
    const certificate = opts.certificate ?? (store ? (host: string) => store.lookup(host) : undefined)
    return {
      name: 'autoconfig',
      http: autoconfigMounts(settings, {
        ...(domains ? { domains } : {}),
        ...(certificate ? { certificate } : {}),
        log: ctx.log.child({ origin: 'autoconfig' }),
        language: () => ctx.services.find(languageOfRef),
      }),
    }
  }
}

export const service: ServiceFactory = autoconfigService()
