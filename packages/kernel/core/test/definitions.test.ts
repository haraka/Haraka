import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  AbortError,
  createExtensionPoint,
  createServiceRef,
  defineCheckFor,
  defineNote,
  definePluginFor,
  definePolicyFor,
  HarakaError,
  PluginError,
  provideExtensionPoint,
  type DecideSpec,
  type SessionContext,
} from '@haraka/core'

describe('definition helpers', () => {
  it('tag plugins, checks and policies with their kind', () => {
    interface Hooks {
      mail: DecideSpec<SessionContext, [], 'reject'>
    }
    assert.equal(definePluginFor<Hooks>()({ name: 'p' }).kind, 'plugin')
    assert.equal(defineCheckFor<Hooks>()({ name: 'c', phase: 'mail', needs: [], run: () => ({}) }).kind, 'check')
    assert.equal(definePolicyFor<Hooks>()({ name: 'pol', phases: ['mail'], decide: () => undefined }).kind, 'policy')
  })

  it('defineNote keeps init only when given', () => {
    assert.deepEqual(defineNote('seen', 'transaction'), { name: 'seen', scope: 'transaction' })
    const init = () => 0
    assert.equal(defineNote('count', 'session', init).init, init)
  })

  it('service refs default to root scope; extension points carry their id', () => {
    assert.deepEqual(createServiceRef('x.dns'), { id: 'x.dns', scope: 'root' })
    assert.deepEqual(createServiceRef('x.log', 'plugin'), { id: 'x.log', scope: 'plugin' })
    const point = createExtensionPoint<{ add(name: string): void }>('x.backends')
    assert.deepEqual(point, { id: 'x.backends' })
    const api = { add: (_name: string) => {} }
    assert.deepEqual(provideExtensionPoint(point, api), { point, api })
  })
})

describe('errors', () => {
  it('HarakaError keeps code, cause and the temporary flag', () => {
    const cause = new Error('io')
    const err = new HarakaError('STORE_BUSY', 'busy', { cause, temporary: true })
    assert.equal(err.name, 'HarakaError')
    assert.equal(err.code, 'STORE_BUSY')
    assert.equal(err.cause, cause)
    assert.equal(err.temporary, true)
    assert.equal(new HarakaError('X', 'x').temporary, false)
  })

  it('AbortError is always temporary', () => {
    const err = new AbortError('ABORT_DISCONNECT', 'client left')
    assert.equal(err.name, 'AbortError')
    assert.equal(err.temporary, true)
  })

  it('PluginError names the plugin, hook and failure', () => {
    const cause = new TypeError('boom')
    const err = new PluginError('spf', 'mail', 'reject', cause)
    assert.equal(err.message, 'plugin spf reject in hook mail')
    assert.equal(err.code, 'PLUGIN_FAILED')
    assert.equal(err.temporary, true)
    assert.equal(err.cause, cause)
    assert.deepEqual([err.plugin, err.hook, err.failure], ['spf', 'mail', 'reject'])
  })

  it('HarakaError recognises an error of its shape from a package that does not import core', () => {
    class ForeignError extends Error {
      readonly code = 'CONFIG_INVALID'
      readonly temporary = false
    }
    const foreign = new ForeignError('smtp.ini: bad')
    assert.ok(foreign instanceof HarakaError)
    assert.ok(!(foreign instanceof PluginError))
    assert.ok(!(foreign instanceof AbortError))
    assert.ok(!(Object.assign(new Error('enoent'), { code: 'ENOENT' }) instanceof HarakaError))
    assert.ok(!({ code: 'X', temporary: false, message: 'x' } instanceof HarakaError))
    assert.ok(new PluginError('p', 'mail', 'throw') instanceof HarakaError)
    assert.ok(!(new HarakaError('X', 'x') instanceof PluginError))
  })
})
