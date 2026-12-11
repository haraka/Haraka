import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type HarakaError, importOptional } from '../../src/core/index.ts'

describe('importOptional', () => {
  it('resolves to the module when the package is installed', async () => {
    const mod = await importOptional(import('node:path'), 'node:path', 'a test')
    assert.equal(typeof mod.join, 'function')
  })

  it('names the package and what needs it when it is not installed', async () => {
    const specifier = '@haraka/not-installed/sub'
    await assert.rejects(
      importOptional(import(specifier), '@haraka/not-installed', 'queue.ini store = postgres'),
      (err: HarakaError) => {
        assert.equal(err.code, 'CONFIG_INVALID')
        assert.equal(
          err.message,
          'queue.ini store = postgres needs @haraka/not-installed: npm install @haraka/not-installed',
        )
        return true
      },
    )
  })

  it('passes on any other failure, also a missing package the optional one imports', async () => {
    const missing = Object.assign(new Error("Cannot find package 'pg' imported from x.js"), {
      code: 'ERR_MODULE_NOT_FOUND',
    })
    await assert.rejects(importOptional(Promise.reject(missing), '@haraka/postgres', 'x'), missing)
    const broken = new SyntaxError('bad')
    await assert.rejects(importOptional(Promise.reject(broken), '@haraka/postgres', 'x'), broken)
  })
})
