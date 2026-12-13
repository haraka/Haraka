import { existsSync } from 'node:fs'
import path from 'node:path'
import { schema } from '@haraka/config/schema'
import type { HarakaService, HttpMount, ServiceContext, ServiceFactory } from 'haraka'
import { hostTitle } from 'haraka/core'
import { DEFAULT_ASSETS } from './build.ts'
import { type AdminConfig, adminConfigShape, appCsp, type RuntimeConfig, runtimeConfig } from './config.ts'
import { type Asset, asset, assetName, loadAssets, pickEncoding } from './static.ts'

export { DEFAULT_ASSETS } from './build.ts'

export interface AdminUiServiceOptions {
  /** Default `/admin`. */
  readonly prefix?: string
  /**
   * Build the app at start when the assets directory has no index.html. Needs esbuild (a dev dependency), so it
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
 * The admin UI as a service: one HTTP mount serving the built single-page app and its runtime
 * config, without authentication. The app signs in through s-auth's `/auth` endpoints and calls the admin API.
 */
export function adminUiService(opts: AdminUiServiceOptions = {}): ServiceFactory {
  return async (ctx: ServiceContext): Promise<HarakaService> => {
    const prefix = (opts.prefix ?? '/admin').replace(/\/+$/, '')
    const handle = await ctx.config.load('admin.ini', schema(adminConfigShape))
    const log = ctx.log.child({ scope: 'boot', origin: 'admin-ui' })
    let config = handle.current().value as AdminConfig
    /** `config.json` by title, each built once: one per name the server goes by; a forged Host adds none. */
    let configAssets = new Map<string, Asset>()
    handle.subscribe((next) => {
      config = next.value as AdminConfig
      configAssets = new Map()
    })
    const dir = config.main.assets === '' ? DEFAULT_ASSETS : path.resolve(config.main.assets)
    const build = opts.build ?? dir === DEFAULT_ASSETS
    let assets = new Map<string, Asset>()
    let problem: string | undefined = 'not started'

    const mount: HttpMount = {
      prefix,
      auth: 'none',
      handle: (request) => serve(request),
    }

    function headers(extra: Record<string, string>): Headers {
      return new Headers({ ...SECURITY_HEADERS, 'content-security-policy': appCsp(config), ...extra })
    }

    /** `config.json` for this request: on a Host that is one of the server's names the app is named after it. */
    async function configAsset(request: Request): Promise<Asset> {
      const title = await hostTitle(request, ctx.ownHost, config.main.title, 'admin')
      let a = configAssets.get(title)
      if (a === undefined) {
        a = asset('config.json', configBody(runtimeConfig(config, title)))
        configAssets.set(title, a)
      }
      return a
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
        return new Response(`admin UI unavailable: ${problem}\n`, {
          status: 503,
          headers: headers({ 'content-type': 'text/plain; charset=utf-8', 'retry-after': '5' }),
        })
      const a = name === 'config.json' ? await configAsset(request) : assets.get(name)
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
      name: 'admin-ui',
      http: [mount],
      start: async () => {
        if (!existsSync(path.join(dir, 'index.html'))) {
          if (!build) {
            problem = `no index.html in ${dir}`
            log.error(`admin-ui: ${problem}`)
            return
          }
          log.info(`admin-ui: building the app into ${dir}`)
          const { buildFailed, buildUi } = await import('./build.ts')
          try {
            await buildUi({ outDir: dir })
          } catch (err) {
            problem = buildFailed(dir, err)
            log.error(`admin-ui: ${problem}`)
            return
          }
        }
        assets = await loadAssets(dir)
        problem = undefined
        log.info(`admin-ui: serving ${assets.size} files from ${dir} at ${prefix}/`)
      },
      health: () => [
        { name: 'admin-ui', ok: problem === undefined, ...(problem === undefined ? {} : { detail: problem }) },
      ],
    }
  }
}

const configBody = (c: RuntimeConfig): Uint8Array => new TextEncoder().encode(JSON.stringify(c))
