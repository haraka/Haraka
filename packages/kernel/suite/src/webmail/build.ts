import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { catalogChunks } from './offline.ts'

const UI = fileURLToPath(new URL('../../ui/webmail/', import.meta.url))
const SHARED = fileURLToPath(new URL('../../ui/shared/', import.meta.url))
const PKG = fileURLToPath(new URL('../../', import.meta.url)).replace(/[\\/]$/, '')

/** The app the package ships: a checkout builds it here (`npm run webmail:build`); an installed package ships it built. */
export const DEFAULT_ASSETS = fileURLToPath(new URL('../../ui-dist/webmail/', import.meta.url))

/** What builds the app into `outDir`: the npm script for the package's own ui-dist, else the build script. */
export function buildCommand(outDir: string): string {
  if (path.resolve(outDir) === path.resolve(DEFAULT_ASSETS)) return `cd ${PKG} && npm run webmail:build`
  return `node ${import.meta.filename} ${outDir}`
}

/** Why the server could not build the app, and what to run as whom: the build writes into `outDir`. */
export function buildFailed(outDir: string, err: unknown): string {
  const owner = ownerOf(outDir)
  const as = owner === undefined ? '' : ` as ${owner}`
  return `the app is not built and building it failed (${(err as Error).message}); run "${buildCommand(outDir)}"${as}, then restart the server`
}

/** `<name> (the owner of <path>)` for `dir` or its nearest existing ancestor: the user the build must run as. */
function ownerOf(dir: string): string | undefined {
  let p = path.resolve(dir)
  while (!existsSync(p)) {
    const parent = path.dirname(p)
    if (parent === p) return undefined
    p = parent
  }
  const uid = statSync(p).uid
  const name = uid === process.getuid?.() ? userInfo().username : userNameOf(uid)
  return `${name} (the owner of ${p})`
}

/** `id -nu` for a uid that is not ours; the uid itself where the system has no name for it. */
export function userNameOf(uid: number): string {
  try {
    return execFileSync('id', ['-nu', String(uid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return `uid ${uid}`
  }
}

export interface BuildOptions {
  readonly outDir: string
  readonly minify?: boolean
}

export interface BuildResult {
  readonly script: string
  readonly style: string
  readonly bytes: number
}

/**
 * Bundles `ui/main.tsx` with esbuild into `<outDir>/assets/<name>-<hash>.{js,css}` and writes `index.html`
 * pointing at them. esbuild is a dev dependency, loaded only here.
 */
export async function buildUi(opts: BuildOptions): Promise<BuildResult> {
  const esbuild = await import('esbuild')
  // Built beside the target and swapped in by rename: a server reading ui-dist never sees the app half written
  const outDir = path.resolve(opts.outDir)
  const staging = `${outDir}.new-${process.pid}`
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  let built: BuildResult
  try {
    built = await buildInto(staging, esbuild, opts.minify ?? true)
  } catch (err) {
    await rm(staging, { recursive: true, force: true })
    throw err
  }
  await swapIn(staging, outDir)
  return built
}

/**
 * The service worker is one file: it cannot `import()`, so without `splitting` esbuild inlines a catalog a namespace
 * loads lazily and both languages ship in `sw.js`.
 */
export function serviceWorkerBuild(
  entry: string,
  outfile: string,
  minify: boolean,
  define: Readonly<Record<string, string>> = {},
): import('esbuild').BuildOptions {
  return {
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    minify,
    logLevel: 'silent',
    define: { ...define },
  }
}

/** The esbuild work, into `staging`, which `buildUi` swaps into place or removes. */
async function buildInto(staging: string, esbuild: typeof import('esbuild'), minify: boolean): Promise<BuildResult> {
  const result = await esbuild.build({
    entryPoints: { app: path.join(UI, 'main.tsx'), book: path.join(UI, 'book.tsx') },
    outdir: path.join(staging, 'assets'),
    entryNames: '[name]-[hash]',
    assetNames: '[name]-[hash]',
    chunkNames: '[name]-[hash]',
    bundle: true,
    // S/MIME's PKI.js loads with `import()` on first use, as its own file
    splitting: true,
    format: 'esm',
    target: 'es2022',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    minify,
    sourcemap: 'linked',
    legalComments: 'linked',
    metafile: true,
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const outputs = Object.keys(result.metafile.outputs).map((o) => path.relative(staging, o).split(path.sep).join('/'))
  const script = outputs.find((o) => /^assets\/app-.*\.js$/.test(o)) as string
  const style = outputs.find((o) => /^assets\/app-.*\.css$/.test(o)) as string
  const template = await readFile(path.join(UI, 'index.html'), 'utf8')
  await writeFile(
    path.join(staging, 'index.html'),
    template.replace('%SCRIPT%', `./${script}`).replace('%STYLE%', `./${style}`),
  )
  const bookScript = outputs.find((o) => /^assets\/book-.*\.js$/.test(o)) as string
  const bookStyle = outputs.find((o) => /^assets\/book-.*\.css$/.test(o)) as string
  const bookTemplate = await readFile(path.join(UI, 'book.html'), 'utf8')
  await writeFile(
    path.join(staging, 'book.html'),
    bookTemplate.replace('%SCRIPT%', `%PREFIX%/${bookScript}`).replace('%STYLE%', `%PREFIX%/${bookStyle}`),
  )
  for (const file of [
    'favicon.svg',
    'icon.svg',
    'icon-maskable.svg',
    'icon-192.png',
    'icon-512.png',
    'apple-touch-icon.png',
    'manifest.webmanifest',
  ])
    await writeFile(path.join(staging, file), await readFile(path.join(UI, file)))
  // The service worker keeps a fixed name: its URL is its identity, and its scope is the folder it is served from.
  // Its cache is named after the build: the new worker drops the last build's assets as it activates.
  await esbuild.build(
    serviceWorkerBuild(path.join(UI, 'sw.ts'), path.join(staging, 'sw.js'), minify, {
      BUILD: JSON.stringify(script),
      CHUNKS: JSON.stringify(catalogChunks(outputs)),
    }),
  )
  const bytes = Object.values(result.metafile.outputs)
    .filter((_, i) => !outputs[i]?.endsWith('.map'))
    .reduce((n, o) => n + o.bytes, 0)
  return { script, style, bytes }
}

/**
 * Replaces `outDir` with `staging`: the old app moves aside and is removed only after the new one is in place, so a
 * server loading `outDir` meanwhile finds a whole app on its retry. A concurrent build that landed in between is
 * replaced too.
 */
async function swapIn(staging: string, outDir: string): Promise<void> {
  const old = `${outDir}.old-${process.pid}`
  for (let attempt = 0; ; attempt++) {
    await rm(old, { recursive: true, force: true })
    await rename(outDir, old).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
    })
    try {
      await rename(staging, outDir)
      break
    } catch (err) {
      if (attempt > 2 || (err as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw err
    }
  }
  await rm(old, { recursive: true, force: true })
}

if (import.meta.main) {
  const out = process.argv[2] ?? fileURLToPath(new URL('../../ui-dist/webmail/', import.meta.url))
  const r = await buildUi({ outDir: out })
  process.stdout.write(`built ${r.script} ${r.style} (${r.bytes} bytes) into ${out}\n`)
}

/**
 * True when a file under `ui/` or `src/` changed after `<outDir>/index.html` was written. An installed package has no
 * `ui/` sources, so its shipped app is never stale.
 */
export async function uiIsStale(outDir: string): Promise<boolean> {
  if (!existsSync(UI)) return false
  const built = (await stat(path.join(outDir, 'index.html'))).mtimeMs
  for (const root of [UI, SHARED, fileURLToPath(new URL('./', import.meta.url))]) {
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && (await stat(path.join(entry.parentPath, entry.name))).mtimeMs > built) return true
    }
  }
  return false
}
