import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { describe, it } from 'node:test'
import { suite } from 'haraka-suite'
import { builtinPlugins } from '../src/create-server.ts'

const createServerUrl = new URL('../src/create-server.ts', import.meta.url).href
const suiteUrl = import.meta.resolve('haraka-suite')

const WATCHED = [
  '@haraka/mailauth',
  '@haraka/dav',
  '@haraka/postgres',
  '@haraka/postgres/store',
  '@haraka/postgres/search',
  '#blob-s3',
  'haraka/blob-s3',
]

/**
 * Which of `WATCHED` a fresh process imports to load the server and `builtinPlugins` for these config/plugins names,
 * with haraka-suite's extension or without.
 */
const imported = (names: readonly string[], withSuite = false): string[] =>
  JSON.parse(
    /\nimported=(.*)\n/.exec(
      execFileSync(process.execPath, [
        '--input-type=module',
        '-e',
        `import module from 'node:module'
const imported = new Set()
const watched = new Set(${JSON.stringify(WATCHED)})
module.registerHooks({ resolve(specifier, context, next) { if (watched.has(specifier)) imported.add(specifier); return next(specifier, context) } })
const { builtinPlugins } = await import(${JSON.stringify(createServerUrl)})
const extensions = ${withSuite} ? [(await import(${JSON.stringify(suiteUrl)})).suite] : []
await builtinPlugins(null, new Set(${JSON.stringify(names)}), extensions)
process.stdout.write('\\nimported=' + JSON.stringify([...imported].sort()) + '\\n')`,
      ]).toString(),
    )?.[1] as string,
  )

describe('built-in plugins', () => {
  it('imports the store drivers, @haraka/mailauth and @haraka/dav only when the config selects them', () => {
    assert.deepEqual(imported(['dkim_sign', 'rspamd']), [])
    assert.deepEqual(imported(['dmarc', 'imip']), ['@haraka/mailauth'])
    assert.deepEqual(imported(['dkim_sign', 'rspamd'], true), [])
    assert.deepEqual(imported(['dmarc', 'imip'], true), ['@haraka/dav', '@haraka/mailauth'])
  })
  it('returns each lazily imported plugin under the name config/plugins uses', async () => {
    const always = new Set((await builtinPlugins(null, new Set(), [suite])).map((d) => d.name))
    const lazy = (await builtinPlugins(null, undefined, [suite])).map((d) => d.name).filter((n) => !always.has(n))
    assert.ok(lazy.includes('imip') && lazy.includes('rspamd_learn') && lazy.includes('spf'))
    for (const name of lazy) {
      const got = (await builtinPlugins(null, new Set([name]), [suite]))
        .map((d) => d.name)
        .filter((n) => !always.has(n))
      assert.deepEqual(got, [name])
    }
  })
})
