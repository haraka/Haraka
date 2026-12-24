import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const UI = fileURLToPath(new URL('../../ui/admin-ui/', import.meta.url))
const PKG = fileURLToPath(new URL('../../', import.meta.url)).replace(/[\\/]$/, '')

/** The app the package ships: a checkout builds it here (`npm run admin-ui:build`); an installed package ships it built. */
export const DEFAULT_ASSETS = fileURLToPath(new URL('../../ui-dist/admin-ui/', import.meta.url))

/** What builds the app into `outDir`: the npm script for the package's own ui-dist, else the build script. */
export function buildCommand(outDir: string): string {
  if (path.resolve(outDir) === path.resolve(DEFAULT_ASSETS)) return `cd ${PKG} && npm run admin-ui:build`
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
 * The esbuild options of the app. `splitting` lets a language's catalog load as a chunk of its own on demand
 * (`assets/<name>-<hash>.js`), so only the language the person uses is fetched.
 */
export function appBuild(
  entry: string,
  outdir: string,
  minify: boolean,
): import('esbuild').BuildOptions & { readonly metafile: true } {
  return {
    entryPoints: { app: entry },
    outdir,
    entryNames: '[name]-[hash]',
    assetNames: '[name]-[hash]',
    chunkNames: '[name]-[hash]',
    bundle: true,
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
  }
}

/**
 * The entry file among the outputs: `assets/app-<hash>.js`. A chunk made for a file named `app-…` is
 * `assets/app-<name>-<hash>.js` and must not match; esbuild's hash is eight upper-case letters and digits.
 */
export function entryOf(outputs: readonly string[], extension: 'js' | 'css'): string {
  const entry = extension === 'js' ? /^assets\/app-[A-Z0-9]{8}\.js$/ : /^assets\/app-[A-Z0-9]{8}\.css$/
  return outputs.find((o) => entry.test(o)) as string
}

/** The esbuild work, into `staging`, which `buildUi` swaps into place or removes. */
async function buildInto(staging: string, esbuild: typeof import('esbuild'), minify: boolean): Promise<BuildResult> {
  const result = await esbuild.build(appBuild(path.join(UI, 'main.tsx'), path.join(staging, 'assets'), minify))
  const outputs = Object.keys(result.metafile.outputs).map((o) => path.relative(staging, o).split(path.sep).join('/'))
  const script = entryOf(outputs, 'js')
  const style = entryOf(outputs, 'css')
  const template = await readFile(path.join(UI, 'index.html'), 'utf8')
  await writeFile(
    path.join(staging, 'index.html'),
    template.replace('%SCRIPT%', `./${script}`).replace('%STYLE%', `./${style}`),
  )
  await writeFile(path.join(staging, 'favicon.svg'), await readFile(path.join(UI, 'favicon.svg')))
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
  const out = process.argv[2] ?? fileURLToPath(new URL('../../ui-dist/admin-ui/', import.meta.url))
  const r = await buildUi({ outDir: out })
  process.stdout.write(`built ${r.script} ${r.style} (${r.bytes} bytes) into ${out}\n`)
}
