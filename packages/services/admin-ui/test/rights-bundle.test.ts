import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// The admin UI and webmail bundle the rights model for the browser: `@haraka/core/rights` must not reach Node built-ins.
test('@haraka/core/rights bundles for the browser', async () => {
  const esbuild = await import('esbuild')
  const result = await esbuild.build({
    stdin: {
      contents: "export * from '@haraka/core/rights'",
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
    },
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  assert.deepEqual(result.errors, [])
  assert.match(result.outputFiles[0]?.text ?? '', /PRESETS/)
})
