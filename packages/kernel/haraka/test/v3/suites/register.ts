import { registerHooks } from 'node:module'
import path from 'node:path'
import { resolveV3CoreImports, standInHook } from '../../../src/v3/core-imports.ts'

/**
 * Loaded with --import by plugin-suites.test.ts: v3's own tests of the bundled plugins (master/test/plugins) load
 * @haraka/v3-test-fixtures as @haraka/test-fixtures, and v3 core modules as the v3 layer's stand-ins.
 */
resolveV3CoreImports()
registerHooks(standInHook(path.join(import.meta.dirname, '..', 'master')))

const outboundFixture = new URL('./outbound-fixture.ts', import.meta.url).href

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@haraka/test-fixtures') return next('@haraka/v3-test-fixtures', context)
    // v3's test/fixtures/outbound.js builds queue files with v3's outbound internals, which v4 does not have
    if (specifier === '../fixtures/outbound.js') return { url: outboundFixture, shortCircuit: true }
    return next(specifier, context)
  },
})
