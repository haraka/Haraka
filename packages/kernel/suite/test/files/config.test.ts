import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type Infer, type Shape, schema } from '@haraka/config/schema'
import { filesConfigShape, MAX_FILE_SIZE_CEILING } from '#files'
import { davConfigShape } from '#dav'
import { jmapConfigShape } from '#jmap'

const validate = <S extends Shape>(shape: S, ini: Record<string, Record<string, string>>) =>
  schema(shape)['~standard'].validate(ini) as { value: Infer<S>; issues?: readonly unknown[] }

describe('files.ini', () => {
  it('defaults to a 2 GiB file limit, no node ceiling beyond a million, 30 days of Trash', () => {
    const { value } = validate(filesConfigShape, {})
    assert.equal(value.main.enabled, true)
    assert.equal(value.limits.max_file_size, 2 * 1024 ** 3)
    assert.equal(value.limits.max_nodes, 1_000_000)
    assert.equal(value.trash.keep, 30 * 86_400_000)
    assert.equal(value.trash.sweep_interval, 3_600_000)
  })

  it('accepts a file limit up to the ceiling and refuses one above it', () => {
    assert.equal(MAX_FILE_SIZE_CEILING, 5 * 1024 ** 3)
    assert.equal(
      validate(filesConfigShape, { limits: { max_file_size: '5GiB' } }).value.limits.max_file_size,
      MAX_FILE_SIZE_CEILING,
    )
    assert.ok(validate(filesConfigShape, { limits: { max_file_size: '6GiB' } }).issues)
    assert.ok(validate(filesConfigShape, { limits: { max_file_size: '0' } }).issues)
  })

  it('takes 0 for no node limit and for keeping Trash for ever', () => {
    const { value } = validate(filesConfigShape, { limits: { max_nodes: '0' }, trash: { keep: '0' } })
    assert.equal(value.limits.max_nodes, 0)
    assert.equal(value.trash.keep, 0)
    assert.ok(validate(filesConfigShape, { limits: { max_nodes: '-1' } }).issues)
  })

  it('refuses a sweep more often than once a second', () => {
    assert.ok(validate(filesConfigShape, { trash: { sweep_interval: '500ms' } }).issues)
  })
})

describe('protocol switches', () => {
  it('dav.ini and jmap.ini have a [files] enabled that defaults to on', () => {
    assert.equal(validate(davConfigShape, {}).value.files.enabled, true)
    assert.equal(validate(jmapConfigShape, {}).value.files.enabled, true)
    assert.equal(validate(davConfigShape, { files: { enabled: 'false' } }).value.files.enabled, false)
    assert.equal(validate(jmapConfigShape, { files: { enabled: 'false' } }).value.files.enabled, false)
  })
})
