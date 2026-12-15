import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

export interface Asset {
  readonly type: string
  readonly body: Uint8Array
  readonly etag: string
  readonly br?: Uint8Array
  readonly gzip?: Uint8Array
  /** Content-hashed names (`assets/app-HASH.js`) never change, so browsers may keep them a year. */
  readonly immutable: boolean
}

/** The web app manifest with the installed app's name set to `title`, as the tab's title is, and its home-screen name. */
export function namedManifest(base: Uint8Array, title: string, short: string): Uint8Array {
  const manifest = JSON.parse(new TextDecoder().decode(base)) as { name: string; short_name: string }
  manifest.name = title
  manifest.short_name = short
  return new TextEncoder().encode(JSON.stringify(manifest))
}

/**
 * The name under the home-screen icon: the server's own `host` without a leading `mail.` or `webmail.` label, so two
 * servers' apps on one phone differ and neither is Apple Mail's "Mail"; that for a host the server does not serve.
 */
export function homeScreenName(host: string | null): string {
  if (host === null) return 'Mail'
  const rest = host.replace(/^(?:web)?mail\./, '')
  return rest.includes('.') ? rest : host
}

/** The app's page with the name iOS prefills in Add to Home Screen (`apple-mobile-web-app-title`). */
export function homeScreenTitle(page: Uint8Array, name: string): Uint8Array {
  const html = new TextDecoder().decode(page)
  const escaped = name.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)
  const at = html.indexOf('</head>')
  const meta = `<meta name="apple-mobile-web-app-title" content="${escaped}">\n`
  return new TextEncoder().encode(at < 0 ? html : `${html.slice(0, at)}${meta}${html.slice(at)}`)
}

export function asset(name: string, body: Uint8Array): Asset {
  const type = TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream'
  const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`
  // Source maps are fetched only by developer tools; compressing them at q11 would dominate start time.
  const compressible =
    /^(text\/|application\/(json|manifest)|image\/svg)/.test(type) && body.length >= 1024 && !name.endsWith('.map')
  return {
    type,
    body,
    etag,
    immutable: /^assets\/.+-[A-Z0-9]{8,}\.[a-z0-9]+$/i.test(name),
    ...(compressible
      ? {
          br: brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }),
          gzip: gzipSync(body, { level: 9 }),
        }
      : {}),
  }
}

/**
 * Every file under `dir`, keyed by its `/`-separated relative path, read once at start. A build swapping in a new app
 * meanwhile removes the files listed from the old one; the load then starts over on the new app.
 */
export async function loadAssets(dir: string): Promise<Map<string, Asset>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await readAssets(dir)
    } catch (err) {
      if (attempt === 3 || (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      await sleep(100)
    }
  }
}

async function readAssets(dir: string): Promise<Map<string, Asset>> {
  const out = new Map<string, Asset>()
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const full = path.join(entry.parentPath, entry.name)
    const name = path.relative(dir, full).split(path.sep).join('/')
    out.set(name, asset(name, await readFile(full)))
  }
  return out
}

/** Maps a URL path below the mount to an asset name; `undefined` for anything that could escape the root. */
export function assetName(rest: string): string | undefined {
  let decoded: string
  try {
    decoded = decodeURIComponent(rest)
  } catch {
    return undefined
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return undefined
  const segments = decoded.split('/').filter((s) => s !== '')
  if (segments.some((s) => s === '..' || s === '.' || s.startsWith('.'))) return undefined
  return segments.length === 0 ? 'index.html' : segments.join('/')
}

/** Picks the encoding (RFC 9110 §12.5.3); q=0 refuses one. */
export function pickEncoding(accept: string | null, a: Asset): 'br' | 'gzip' | undefined {
  if (accept === null) return undefined
  const q = new Map<string, number>()
  for (const part of accept.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';')
    const qp = params.map((p) => p.trim()).find((p) => p.startsWith('q='))
    q.set(name as string, qp === undefined ? 1 : Number(qp.slice(2)) || 0)
  }
  const ok = (e: string): boolean => (q.get(e) ?? q.get('*') ?? 0) > 0
  if (a.br !== undefined && ok('br')) return 'br'
  if (a.gzip !== undefined && ok('gzip')) return 'gzip'
  return undefined
}
