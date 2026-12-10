import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { defineCheck, definePlugin, definePolicy, type StandardSchemaV1, toConfigSpec } from 'haraka'

const standard: StandardSchemaV1<unknown, { readonly n: number }> = {
  '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v as { n: number } }) },
}

describe('haraka definers', () => {
  it('wrap a bare DSL shape with schema()', () => {
    const p = definePlugin({ name: 'p', config: { file: 'p.ini', schema: { main: { n: 'int=3' } } } })
    assert.equal(p.kind, 'plugin')
    assert.equal(p.config?.file, 'p.ini')
    assert.equal(p.config?.schema['~standard'].vendor, 'haraka')
    assert.deepEqual(p.config?.schema['~standard'].validate({}), { value: { main: { n: 3 } } })
  })

  it('pass a Standard Schema through untouched', () => {
    const spec = { file: 'p.json', schema: standard }
    assert.equal(toConfigSpec(spec), spec)
    assert.equal(definePlugin({ name: 'p', config: spec }).config, spec)
  })

  it('leave a plugin without config alone', () => {
    assert.deepEqual(definePlugin({ name: 'p' }), { name: 'p', kind: 'plugin' })
  })

  it('apply to checks and policies too', () => {
    const c = defineCheck({
      name: 'c',
      phase: 'mail',
      needs: [],
      config: { file: 'c.ini', schema: { a: 'bool=true' } },
      run: () => ({}),
    })
    assert.equal(c.kind, 'check')
    assert.deepEqual(c.config?.schema['~standard'].validate({}), { value: { a: true } })
    const pol = definePolicy({ name: 'pol', phases: ['data_post'], decide: () => undefined })
    assert.equal(pol.kind, 'policy')
  })
})
