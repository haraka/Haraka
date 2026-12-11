import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ENTRY = fileURLToPath(new URL('../../ui/lists/archive.ts', import.meta.url))
/** Where `npm run build:ui` writes the script an installed package ships. */
export const SHIPPED = fileURLToPath(new URL('../../ui-dist/lists/archive.js', import.meta.url))

/** Bundles `ui/archive.ts` (DOMPurify and the webmail's sanitiser) for browsers. esbuild is a dev dependency. */
export async function buildArchiveScript(entry = ENTRY): Promise<Uint8Array<ArrayBuffer>> {
  const esbuild = await import('esbuild')
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'iife',
    target: 'es2022',
    minify: true,
    write: false,
    logLevel: 'silent',
  })
  return (result.outputFiles[0] as { contents: Uint8Array<ArrayBuffer> }).contents
}

/** The archive script: a checkout builds it from `ui/`, so it follows the sources; an installed package ships it. */
export async function archiveScript(entry = ENTRY, shipped = SHIPPED): Promise<Uint8Array<ArrayBuffer>> {
  return existsSync(entry) ? buildArchiveScript(entry) : readFile(shipped)
}

if (import.meta.main) {
  await mkdir(path.dirname(SHIPPED), { recursive: true })
  await writeFile(SHIPPED, await buildArchiveScript())
}
