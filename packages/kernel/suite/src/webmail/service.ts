import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { getCACertificates } from 'node:tls'
import { schema } from '@haraka/config/schema'
import type { HarakaService, HttpMount, ServiceContext, ServiceFactory } from 'haraka'
import { hostTitle, ownHostname, type ServiceRef } from 'haraka/core'
import { addressList } from 'haraka/core/public-net'
import { bookingEngineRef } from '../booking/engine.ts'
import { eventMeetingsRef } from '../booking/meetings.ts'
import { bookingHandler, MAX_BODY } from '../booking/http.ts'
import { webAuthRef } from '../jmap/web-auth-ref.ts'
import { DEFAULT_ASSETS } from './build.ts'
import { appCsp, type RuntimeConfig, runtimeConfig, type WebmailConfig, webmailConfigShape } from './config.ts'
import { createImageProxy, imageProxyRef, persistentImageKey } from './image-proxy.ts'
import {
  type Asset,
  asset,
  assetName,
  homeScreenName,
  homeScreenTitle,
  loadAssets,
  namedManifest,
  pickEncoding,
} from './static.ts'

export { DEFAULT_ASSETS } from './build.ts'

export interface WebmailServiceOptions {
  /** Default `/webmail`. */
  readonly prefix?: string
  /**
   * Build the app at start when the assets directory has no index.html or is older than the app's sources. Needs esbuild (a dev dependency), so it
   * suits a repository checkout; an installed package ships the built app. Default true for the package's own
   * `ui-dist`, false for a configured directory.
   */
  readonly build?: boolean
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
} as const

/**
 * The webmail as a service: one HTTP mount serving the built single-page app and its runtime
 * config, without authentication. The app signs in through the auth endpoints and talks only JMAP.
 */
export function webmailService(opts: WebmailServiceOptions = {}): ServiceFactory {
  return async (ctx: ServiceContext): Promise<HarakaService> => {
    const prefix = (opts.prefix ?? '/webmail').replace(/\/+$/, '')
    const handle = await ctx.config.load('webmail.ini', schema(webmailConfigShape))
    const log = ctx.log.child({ scope: 'boot', origin: 'webmail' })
    let config = handle.current().value as WebmailConfig
    let imageAllow = addressList(config.images.allow)
    /** `config.json` and the manifest by title, each built once: one per name the server goes by; a forged Host adds none. */
    let byTitle = new Map<
      string,
      { readonly config: Asset; readonly manifest: Asset | undefined; readonly page: Asset | undefined }
    >()
    handle.subscribe((next) => {
      config = next.value as WebmailConfig
      imageAllow = addressList(config.images.allow)
      byTitle = new Map()
    })
    const images = createImageProxy({
      key: ctx.root ? persistentImageKey(path.join(ctx.root, 'data', 'image-proxy.key')) : randomBytes(32),
      path: `${prefix}/image`,
      allow: () => imageAllow,
    })
    const dir = config.main.assets === '' ? DEFAULT_ASSETS : path.resolve(config.main.assets)
    const build = opts.build ?? dir === DEFAULT_ASSETS
    let assets = new Map<string, Asset>()
    let problem: string | undefined = 'not started'
    let rootsAsset: Asset | undefined
    const smimeRoots = (): Asset | undefined => {
      if (!config.smime.enabled) return undefined
      rootsAsset ??= asset(
        ROOTS,
        new TextEncoder().encode(
          [...new Set([...getCACertificates('default'), ...getCACertificates('system')])].join('\n'),
        ),
      )
      return rootsAsset
    }

    const mount: HttpMount = {
      prefix,
      auth: 'none',
      handle: (request, signal, client) =>
        new URL(request.url).pathname.startsWith(`${prefix}/image/`)
          ? images.handle(request, signal, client?.ip)
          : serve(request),
    }
    let bookPage: Uint8Array | undefined
    const book = bookingHandler({
      engine: () => ctx.services.find(bookingEngineRef),
      meetings: () => ctx.services.find(eventMeetingsRef),
      page: () => bookPage,
      // the host of a video call is the page's owner: a webmail session, never a visitor's link
      session: async (request, signal) => {
        const web = ctx.services.find(webAuthRef)
        if (!web) return null
        const verified = await web.verifyRequest(request, undefined, signal, { appPasswords: false })
        return verified.ok ? verified.principal.account : null
      },
      signIn: (path) => `${prefix}/?return=${encodeURIComponent(path)}`,
      domainOf: ctx.localDomainOf ?? (async () => null),
      services: ctx.services,
      ...(ctx.ownHost && { ownHost: ctx.ownHost }),
    })
    /** Public booking pages: the visitor app from these assets, the engine from the JMAP service. */
    const bookMount: HttpMount = {
      prefix: '/book',
      auth: 'none',
      maxBodyBytes: MAX_BODY,
      handle: (request, signal, client) => book(request, signal, client?.ip ?? null),
    }
    // The server's bare address opens the webmail; every other path stays with its own mount (or 404).
    const root: HttpMount = {
      prefix: '/',
      exact: true,
      auth: 'none',
      handle: async (request) =>
        request.method === 'GET' || request.method === 'HEAD'
          ? new Response(null, { status: 302, headers: headers({ location: `${prefix}/` }) })
          : new Response('method not allowed', { status: 405, headers: headers({ allow: 'GET, HEAD' }) }),
    }

    function headers(extra: Record<string, string>): Headers {
      return new Headers({ ...SECURITY_HEADERS, 'content-security-policy': appCsp(config), ...extra })
    }

    /**
     * `config.json`, the manifest and the page for this request: on a Host that is one of the server's names the app is
     * named after it.
     */
    async function namedAssets(request: Request) {
      const title = await hostTitle(request, ctx.ownHost, config.main.title)
      let named = byTitle.get(title)
      if (named === undefined) {
        const manifest = assets.get(MANIFEST)
        const page = assets.get(INDEX)
        const short = homeScreenName(await ownHostname(request, ctx.ownHost))
        named = {
          config: asset('config.json', configBody(runtimeConfig(config, title))),
          manifest: manifest && asset(MANIFEST, namedManifest(manifest.body, title, short)),
          page: page && asset(INDEX, homeScreenTitle(page.body, short)),
        }
        byTitle.set(title, named)
      }
      return named
    }

    async function serve(request: Request): Promise<Response> {
      if (request.method !== 'GET' && request.method !== 'HEAD')
        return new Response('method not allowed', { status: 405, headers: headers({ allow: 'GET, HEAD' }) })
      const url = new URL(request.url)
      if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`))
        return new Response('not found', { status: 404, headers: headers({ 'content-type': 'text/plain' }) })
      const rest = url.pathname.slice(prefix.length)
      if (rest === '')
        return new Response(null, { status: 308, headers: headers({ location: `${prefix}/${url.search}` }) })
      const name = assetName(rest)
      if (name === undefined)
        return new Response('bad path', { status: 400, headers: headers({ 'content-type': 'text/plain' }) })
      if (problem !== undefined && name !== 'config.json')
        return new Response(`webmail unavailable: ${problem}\n`, {
          status: 503,
          headers: headers({ 'content-type': 'text/plain; charset=utf-8', 'retry-after': '5' }),
        })
      const a =
        name === 'config.json' || name === MANIFEST || name === INDEX
          ? (await namedAssets(request))[name === MANIFEST ? 'manifest' : name === INDEX ? 'page' : 'config']
          : name === ROOTS
            ? smimeRoots()
            : assets.get(name)
      if (a === undefined)
        return new Response('not found', { status: 404, headers: headers({ 'content-type': 'text/plain' }) })
      const common = {
        'content-type': a.type,
        etag: a.etag,
        vary: 'accept-encoding',
        'cache-control': a.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      }
      const inm = request.headers.get('if-none-match')
      if (inm?.split(',').some((t) => t.trim().replace(/^W\//, '') === a.etag))
        return new Response(null, { status: 304, headers: headers(common) })
      const encoding = pickEncoding(request.headers.get('accept-encoding'), a)
      const body = encoding === undefined ? a.body : (a[encoding] as Uint8Array)
      return new Response(request.method === 'HEAD' ? null : (body as Uint8Array<ArrayBuffer>), {
        status: 200,
        headers: headers({
          ...common,
          'content-length': String(body.length),
          ...(encoding ? { 'content-encoding': encoding } : {}),
        }),
      })
    }

    return {
      name: 'webmail',
      http: prefix === '' ? [mount, bookMount] : [mount, root, bookMount],
      provides: [{ ref: imageProxyRef as ServiceRef<unknown>, impl: images }],
      start: async () => {
        const missing = !existsSync(path.join(dir, 'index.html'))
        if (missing && !build) {
          problem = `no index.html in ${dir}`
          log.error(`webmail: ${problem}`)
          return
        }
        if (build) {
          const { buildFailed, buildUi, uiIsStale } = await import('./build.ts')
          // a checkout keeps ui-dist across pulls, so rebuild when the sources are newer
          if (missing || (await uiIsStale(dir))) {
            log.info(`webmail: building the app into ${dir}`)
            try {
              await buildUi({ outDir: dir })
            } catch (err) {
              problem = buildFailed(dir, err)
              log.error(`webmail: ${problem}`)
              return
            }
          }
        }
        assets = await loadAssets(dir)
        const bookHtml = assets.get(BOOK)
        // the page is served under /book/, so it names the app's files by their absolute path
        bookPage =
          bookHtml && new TextEncoder().encode(new TextDecoder().decode(bookHtml.body).replaceAll('%PREFIX%', prefix))
        byTitle = new Map()
        problem = undefined
        log.info(`webmail: serving ${assets.size} files from ${dir} at ${prefix}/`)
      },
      health: () => [
        { name: 'webmail', ok: problem === undefined, ...(problem === undefined ? {} : { detail: problem }) },
      ],
    }
  }
}

/**
 * The roots the app verifies S/MIME signatures against: the Mozilla set built into Node, plus NODE_EXTRA_CA_CERTS
 * (`getCACertificates('default')`), plus the operating system's store, which usually also trusts the CAs that issue
 * email-only certificates. Public data, so it is served like the app's files; the browser cannot read the operating
 * system's store itself.
 */
const ROOTS = 'smime-roots.pem'
const MANIFEST = 'manifest.webmanifest'
const INDEX = 'index.html'
const BOOK = 'book.html'

const configBody = (c: RuntimeConfig): Uint8Array => new TextEncoder().encode(JSON.stringify(c))
